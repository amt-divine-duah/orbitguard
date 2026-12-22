import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  type FeeBumpTransaction,
  Keypair,
  Operation,
  type Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { stellarExpertTxUrl } from "./config.ts";
import { OrbitGuardBlockedError, parseContractError } from "./errors.ts";

/** Valid Ed25519 zero account used purely as a local read-only simulation source (0 RPC calls). */
const DUMMY_READ_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export interface BaseClientOptions {
  contractId: string;
  rpcUrl: string;
  networkPassphrase: string;
  network?: string;
}

export type FeeSponsorFn = (
  innerTx: Transaction,
) => Promise<FeeBumpTransaction> | FeeBumpTransaction;

export interface AgentClientOptions extends BaseClientOptions {
  agentSecretKey: string;
  /** Optional Stellar Fee-Bump sponsor so the agent account needs only minimal base reserve. */
  feeSponsor?: FeeSponsorFn;
}

export interface OwnerClientOptions extends BaseClientOptions {
  ownerSecretKey: string;
}

export interface VaultInfoView {
  owner: string;
  token: string;
  balance: string;
}

export interface AgentPolicyView {
  maxPerTx: string;
  dailyLimit: string;
  allowedMerchants: string[];
  active: boolean;
}

export interface AgentStatusView {
  policy: AgentPolicyView;
  spent24h: string;
  remaining24h: string;
  totalSpentLifetime: string;
  txCount: number;
  vaultBalance: string;
}

export interface TxResult<T = unknown> {
  txHash: string;
  ledger: number;
  stellarExpertUrl: string;
  result: T;
}

export interface PaymentReceiptView {
  agent: string;
  merchant: string;
  amount: string;
  resourceId: string;
  spent24h: string;
  remaining24h: string;
  timestamp: number;
}

/**
 * Shared read-only + transaction lifecycle base for OrbitGuard Soroban clients.
 *
 * Security boundary:
 *  - `AgentStellarClient` holds ONLY `agentSecretKey` (never touches `OWNER_SECRET_KEY`).
 *  - `OwnerStellarClient` holds ONLY `ownerSecretKey` (used strictly by the control server).
 */
class BaseOrbitGuardClient {
  protected readonly server: rpc.Server;
  protected readonly contract: Contract;
  protected readonly contractId: string;
  protected readonly networkPassphrase: string;
  protected readonly network: string;
  private readonly signerQueues = new Map<string, Promise<unknown>>();

  constructor(options: BaseClientOptions) {
    if (!options.contractId) {
      throw new Error("ORBITGUARD_CONTRACT_ID is missing. Run `npm run setup:testnet` first.");
    }
    this.contractId = options.contractId;
    this.server = new rpc.Server(options.rpcUrl);
    this.contract = new Contract(options.contractId);
    this.networkPassphrase = options.networkPassphrase;
    this.network = options.network ?? "testnet";
  }

  /** Serializes write submissions per signer to avoid Stellar sequence-number collisions. */
  protected enqueueForSigner<T>(publicKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.signerQueues.get(publicKey) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    this.signerQueues.set(publicKey, next);
    return next;
  }

  /**
   * Executes a free read-only simulation using a local zero-sequence Account
   * (1 Soroban RPC call total instead of 2).
   */
  protected async simulateRead<T>(method: string, args: xdr.ScVal[]): Promise<T> {
    const dummySource = new Account(DUMMY_READ_ACCOUNT, "0");
    const tx = new TransactionBuilder(dummySource, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      const parsed = parseContractError(sim.error, this.contractId, sim.events);
      if (parsed) throw new OrbitGuardBlockedError(parsed, sim.error);
      throw new Error(`Simulation failed for ${method}: ${sim.error}`);
    }
    if (!sim.result?.retval) {
      throw new Error(`Simulation for ${method} returned no value`);
    }
    return scValToNative(sim.result.retval) as T;
  }

  /**
   * Simulates, optionally restores archived footprint entries, signs, submits (retrying
   * `TRY_AGAIN_LATER`), and polls strictly past transaction expiry (`30s` tx vs `45s` poll)
   * so confirmed spends are never silently dropped as timeouts.
   */
  protected async invokeWrite<T>(
    signer: Keypair,
    method: string,
    args: xdr.ScVal[],
    preflightOutsideQueue = false,
    feeSponsor?: FeeSponsorFn,
  ): Promise<TxResult<T>> {
    // Optional fast-fail simulation outside the write queue so blocked agent calls return
    // immediately (~230ms) without waiting behind an in-flight on-chain confirmation.
    if (preflightOutsideQueue) {
      const probeTx = new TransactionBuilder(new Account(signer.publicKey(), "0"), {
        fee: BASE_FEE,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(this.contract.call(method, ...args))
        .setTimeout(30)
        .build();
      const probeSim = await this.server.simulateTransaction(probeTx);
      if (rpc.Api.isSimulationError(probeSim)) {
        const parsed = parseContractError(probeSim.error, this.contractId, probeSim.events);
        if (parsed) throw new OrbitGuardBlockedError(parsed, probeSim.error);
        throw new Error(`Soroban simulation failed (${method}): ${probeSim.error}`);
      }
    }

    return this.enqueueForSigner(signer.publicKey(), async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const sourceAccount = await this.server.getAccount(signer.publicKey());
        const fee = (10_000 * attempt).toString();
        const tx = new TransactionBuilder(sourceAccount, {
          fee,
          networkPassphrase: this.networkPassphrase,
        })
          .addOperation(this.contract.call(method, ...args))
          .setTimeout(30)
          .build();

        let sim = await this.server.simulateTransaction(tx);
        if (rpc.Api.isSimulationError(sim)) {
          const parsed = parseContractError(sim.error, this.contractId, sim.events);
          if (parsed) throw new OrbitGuardBlockedError(parsed, sim.error);
          throw new Error(`Soroban simulation failed (${method}): ${sim.error}`);
        }

        // Automatically restore archived entries if RPC returns a restorePreamble.
        if (rpc.Api.isSimulationRestore(sim)) {
          const restoreAccount = await this.server.getAccount(signer.publicKey());
          const restoreTx = new TransactionBuilder(restoreAccount, {
            fee: BASE_FEE,
            networkPassphrase: this.networkPassphrase,
          })
            .setSorobanData(sim.restorePreamble.transactionData.build())
            .addOperation(Operation.restoreFootprint({}))
            .setTimeout(30)
            .build();
          restoreTx.sign(signer);
          const restoreSent = await this.server.sendTransaction(restoreTx);
          if (restoreSent.status === "PENDING") {
            await this.pollUntilSettled(restoreSent.hash, "restoreFootprint", 45_000);
          }
          // Re-simulate with fresh sequence after restore.
          continue;
        }

        const assembled = rpc.assembleTransaction(tx, sim).build();
        assembled.sign(signer);

        const toSubmit: Transaction | FeeBumpTransaction = feeSponsor
          ? await feeSponsor(assembled)
          : assembled;
        const sent = await this.server.sendTransaction(toSubmit);
        if (sent.status === "TRY_AGAIN_LATER") {
          if (attempt < 3) {
            await new Promise((r) => setTimeout(r, 1500 * attempt));
            continue;
          }
          throw new Error(`Soroban RPC returned TRY_AGAIN_LATER after 3 attempts (${method})`);
        }
        if (sent.status === "ERROR") {
          const errDetail = sent.errorResult
            ? JSON.stringify(sent.errorResult.toXDR("base64"))
            : "sendTransaction returned ERROR";
          throw new Error(`Transaction rejected by RPC (${method}): ${errDetail}`);
        }

        // Poll deadline (45s) strictly exceeds tx timeout (30s) to prevent double-spend races.
        return this.pollUntilSettled<T>(sent.hash, method, 45_000);
      }

      throw new Error(`Exhausted submission retries (${method})`);
    });
  }

  private async pollUntilSettled<T>(
    txHash: string,
    method: string,
    maxWaitMs: number,
  ): Promise<TxResult<T>> {
    const deadline = Date.now() + maxWaitMs;
    let delayMs = 700;

    while (Date.now() < deadline) {
      let statusResp: rpc.Api.GetTransactionResponse;
      try {
        statusResp = await this.server.getTransaction(txHash);
      } catch {
        // Retry transient RPC network blips while tx is still in-flight.
        await new Promise((r) => setTimeout(r, delayMs));
        delayMs = Math.min(1500, Math.round(delayMs * 1.25));
        continue;
      }

      if (statusResp.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        const decoded = statusResp.returnValue
          ? (scValToNative(statusResp.returnValue) as T)
          : (undefined as T);
        return {
          txHash,
          ledger: statusResp.ledger,
          stellarExpertUrl: stellarExpertTxUrl(txHash, this.network),
          result: decoded,
        };
      }

      if (statusResp.status === rpc.Api.GetTransactionStatus.FAILED) {
        // Decode on-chain guardrail rejection (e.g. concurrent Kill Switch landing before pay).
        const parsed = parseContractError(
          `Transaction ${txHash} failed on-chain (${method})`,
          this.contractId,
          statusResp.diagnosticEventsXdr,
        );
        if (parsed) {
          throw new OrbitGuardBlockedError(
            parsed,
            `On-chain failure in tx ${txHash}`,
            txHash,
          );
        }
        throw new Error(`Transaction ${txHash} failed on-chain (${method})`);
      }

      await new Promise((r) => setTimeout(r, delayMs));
      delayMs = Math.min(1500, Math.round(delayMs * 1.2));
    }

    throw new Error(`Timed out waiting for transaction ${txHash} (${method})`);
  }

  // ---------------------------------------------------------------------------
  // Read Views (Zero Private Keys Required)
  // ---------------------------------------------------------------------------

  async getVaultInfo(): Promise<VaultInfoView> {
    const raw = await this.simulateRead<{ owner: string; token: string; balance: bigint }>(
      "get_vault_info",
      [],
    );
    return {
      owner: String(raw.owner),
      token: String(raw.token),
      balance: BigInt(raw.balance).toString(),
    };
  }

  async getAgentStatus(agentPublicKey: string): Promise<AgentStatusView> {
    const raw = await this.simulateRead<{
      policy: {
        max_per_tx: bigint;
        daily_limit: bigint;
        allowed_merchants: string[];
        active: boolean;
      };
      spent_24h: bigint;
      remaining_24h: bigint;
      total_spent_lifetime: bigint;
      tx_count: bigint;
      vault_balance: bigint;
    }>("get_agent_status", [new Address(agentPublicKey).toScVal()]);

    return {
      policy: {
        maxPerTx: BigInt(raw.policy.max_per_tx).toString(),
        dailyLimit: BigInt(raw.policy.daily_limit).toString(),
        allowedMerchants: raw.policy.allowed_merchants.map(String),
        active: Boolean(raw.policy.active),
      },
      spent24h: BigInt(raw.spent_24h).toString(),
      remaining24h: BigInt(raw.remaining_24h).toString(),
      totalSpentLifetime: BigInt(raw.total_spent_lifetime).toString(),
      txCount: Number(raw.tx_count),
      vaultBalance: BigInt(raw.vault_balance).toString(),
    };
  }

  async canPay(
    agentPublicKey: string,
    merchantPublicKey: string,
    amountStroops: bigint,
  ): Promise<{ allowed: true } | { allowed: false; code: string; contractCode: number; label: string; reason: string }> {
    try {
      await this.simulateRead<void>("can_pay", [
        new Address(agentPublicKey).toScVal(),
        new Address(merchantPublicKey).toScVal(),
        nativeToScVal(amountStroops, { type: "i128" }),
      ]);
      return { allowed: true };
    } catch (err) {
      if (err instanceof OrbitGuardBlockedError) {
        return {
          allowed: false,
          code: err.info.code,
          contractCode: err.info.contractCode,
          label: err.info.label,
          reason: err.info.description,
        };
      }
      throw err;
    }
  }
}

/**
 * Restricted Agent SDK client — holds ONLY `agentSecretKey`.
 * Safe to embed directly in AI agent runtimes without exposing `OWNER_SECRET_KEY`.
 */
export class AgentStellarClient extends BaseOrbitGuardClient {
  private readonly agentKeypair: Keypair;
  private readonly feeSponsor?: FeeSponsorFn;

  constructor(options: AgentClientOptions) {
    super(options);
    if (!options.agentSecretKey) {
      throw new Error("agentSecretKey is required to construct AgentStellarClient");
    }
    this.agentKeypair = Keypair.fromSecret(options.agentSecretKey);
    this.feeSponsor = options.feeSponsor;
  }

  public get agentPublicKey(): string {
    return this.agentKeypair.publicKey();
  }

  public get configuredContractId(): string {
    return this.contractId;
  }

  public get configuredNetwork(): string {
    return this.network;
  }

  async getMyStatus(): Promise<AgentStatusView> {
    return this.getAgentStatus(this.agentKeypair.publicKey());
  }

  async canIPay(merchantPublicKey: string, amountStroops: bigint) {
    return this.canPay(this.agentKeypair.publicKey(), merchantPublicKey, amountStroops);
  }

  async payAsAgent(
    merchantPublicKey: string,
    amountStroops: bigint,
    resourceId: string,
  ): Promise<TxResult<PaymentReceiptView>> {
    const txRes = await this.invokeWrite<{
      agent: string;
      merchant: string;
      amount: bigint;
      resource_id: string;
      spent_24h: bigint;
      remaining_24h: bigint;
      timestamp: bigint;
    }>(
      this.agentKeypair,
      "pay",
      [
        new Address(this.agentKeypair.publicKey()).toScVal(),
        new Address(merchantPublicKey).toScVal(),
        nativeToScVal(amountStroops, { type: "i128" }),
        nativeToScVal(resourceId, { type: "string" }),
      ],
      true, // preflight outside write queue for instant guardrail blocks
      this.feeSponsor,
    );

    const r = txRes.result;
    return {
      ...txRes,
      result: {
        agent: String(r.agent),
        merchant: String(r.merchant),
        amount: BigInt(r.amount).toString(),
        resourceId: String(r.resource_id),
        spent24h: BigInt(r.spent_24h).toString(),
        remaining24h: BigInt(r.remaining_24h).toString(),
        timestamp: Number(r.timestamp),
      },
    };
  }
}

/**
 * Privileged Owner control client — holds `ownerSecretKey`.
 * Used strictly by the authenticated local control server, NEVER imported by AI agents.
 */
export class OwnerStellarClient extends BaseOrbitGuardClient {
  private readonly ownerKeypair: Keypair;

  constructor(options: OwnerClientOptions) {
    super(options);
    if (!options.ownerSecretKey) {
      throw new Error("ownerSecretKey is required to construct OwnerStellarClient");
    }
    this.ownerKeypair = Keypair.fromSecret(options.ownerSecretKey);
  }

  /**
   * Wraps an already-signed Agent transaction in a Stellar Fee-Bump Transaction so the
   * Agent holds only minimal base reserve XLM (zero unguarded spendable balance).
   * Note: Fee-Bump signs ONLY the outer fee envelope — NEVER any inner Soroban auth entry.
   */
  sponsorTransaction(innerTx: Transaction): FeeBumpTransaction {
    const outerFeePerOp = (BigInt(innerTx.fee) + 10_000n).toString();
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      this.ownerKeypair,
      outerFeePerOp,
      innerTx,
      this.networkPassphrase,
    );
    feeBump.sign(this.ownerKeypair);
    return feeBump;
  }

  async revokeAgent(agentPublicKey: string): Promise<TxResult<void>> {
    return this.invokeWrite<void>(this.ownerKeypair, "revoke_agent", [
      new Address(agentPublicKey).toScVal(),
    ]);
  }

  async reactivateAgent(agentPublicKey: string): Promise<TxResult<void>> {
    return this.invokeWrite<void>(this.ownerKeypair, "reactivate_agent", [
      new Address(agentPublicKey).toScVal(),
    ]);
  }

  async addMerchant(agentPublicKey: string, merchantPublicKey: string): Promise<TxResult<void>> {
    return this.invokeWrite<void>(this.ownerKeypair, "add_merchant", [
      new Address(agentPublicKey).toScVal(),
      new Address(merchantPublicKey).toScVal(),
    ]);
  }

  async removeMerchant(agentPublicKey: string, merchantPublicKey: string): Promise<TxResult<void>> {
    return this.invokeWrite<void>(this.ownerKeypair, "remove_merchant", [
      new Address(agentPublicKey).toScVal(),
      new Address(merchantPublicKey).toScVal(),
    ]);
  }

  /** Atomically updates only limits on-chain without touching Kill Switch or allowlist. */
  async updateLimits(
    agentPublicKey: string,
    maxPerTx: bigint,
    dailyLimit: bigint,
  ): Promise<TxResult<void>> {
    return this.invokeWrite<void>(this.ownerKeypair, "update_limits", [
      new Address(agentPublicKey).toScVal(),
      nativeToScVal(maxPerTx, { type: "i128" }),
      nativeToScVal(dailyLimit, { type: "i128" }),
    ]);
  }

  async setPolicy(
    agentPublicKey: string,
    maxPerTx: bigint,
    dailyLimit: bigint,
    allowedMerchants: string[],
    active: boolean,
  ): Promise<TxResult<void>> {
    return this.invokeWrite<void>(this.ownerKeypair, "set_policy", [
      new Address(agentPublicKey).toScVal(),
      nativeToScVal(maxPerTx, { type: "i128" }),
      nativeToScVal(dailyLimit, { type: "i128" }),
      xdr.ScVal.scvVec(allowedMerchants.map((addr) => new Address(addr).toScVal())),
      nativeToScVal(active, { type: "bool" }),
    ]);
  }

  async fundVault(amountStroops: bigint): Promise<TxResult<bigint>> {
    return this.invokeWrite<bigint>(this.ownerKeypair, "fund", [
      nativeToScVal(amountStroops, { type: "i128" }),
    ]);
  }
}
