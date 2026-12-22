import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import type { OrbitGuardEnvConfig } from "./config.ts";
import { stellarExpertTxUrl } from "./config.ts";
import { OrbitGuardBlockedError, parseContractError } from "./errors.ts";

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
 * Typed Stellar Testnet client for the OrbitGuard Vault & Policy Soroban contract.
 *
 * Notice the clean security boundary:
 *  - Agent payments (`payAsAgent`) are signed ONLY by `agentKeypair`.
 *  - Policy, allowlist, funding, and Kill Switch actions are signed by `ownerKeypair`.
 */
export class OrbitGuardStellarClient {
  private readonly server: rpc.Server;
  private readonly contract: Contract;
  private readonly networkPassphrase: string;
  private readonly ownerKeypair: Keypair;
  private readonly agentKeypair: Keypair;
  private readonly signerQueues = new Map<string, Promise<unknown>>();

  constructor(config: OrbitGuardEnvConfig) {
    if (!config.contractId) {
      throw new Error("ORBITGUARD_CONTRACT_ID is missing. Run `npm run setup:testnet` first.");
    }
    this.server = new rpc.Server(config.rpcUrl);
    this.contract = new Contract(config.contractId);
    this.networkPassphrase = config.networkPassphrase;
    this.ownerKeypair = Keypair.fromSecret(config.ownerSecretKey);
    this.agentKeypair = Keypair.fromSecret(config.agentSecretKey);
  }

  /** Serializes write transactions per signer to avoid Stellar sequence-number races. */
  private enqueueForSigner<T>(publicKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.signerQueues.get(publicKey) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    this.signerQueues.set(publicKey, next);
    return next;
  }

  /** Executes a free read-only contract simulation (no signature or gas spent). */
  private async simulateRead<T>(method: string, args: xdr.ScVal[]): Promise<T> {
    const sourceAccount = await this.server.getAccount(this.ownerKeypair.publicKey());
    const tx = new TransactionBuilder(sourceAccount, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      const parsed = parseContractError(sim.error);
      if (parsed) throw new OrbitGuardBlockedError(parsed, sim.error);
      throw new Error(`Simulation failed for ${method}: ${sim.error}`);
    }
    if (!sim.result?.retval) {
      throw new Error(`Simulation for ${method} returned no value`);
    }
    return scValToNative(sim.result.retval) as T;
  }

  /**
   * Simulates, signs, submits, and confirms a state-changing Soroban transaction.
   * If a contract guardrail rejects the call during simulation, throws `OrbitGuardBlockedError`
   * immediately without wasting Testnet transaction fees.
   */
  private async invokeWrite<T>(
    signer: Keypair,
    method: string,
    args: xdr.ScVal[],
  ): Promise<TxResult<T>> {
    return this.enqueueForSigner(signer.publicKey(), async () => {
      const sourceAccount = await this.server.getAccount(signer.publicKey());
      const tx = new TransactionBuilder(sourceAccount, {
        fee: BASE_FEE,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(this.contract.call(method, ...args))
        .setTimeout(60)
        .build();

      const sim = await this.server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim)) {
        const parsed = parseContractError(sim.error);
        if (parsed) throw new OrbitGuardBlockedError(parsed, sim.error);
        throw new Error(`Soroban simulation failed (${method}): ${sim.error}`);
      }

      const assembled = rpc.assembleTransaction(tx, sim).build();
      assembled.sign(signer);

      const sent = await this.server.sendTransaction(assembled);
      if (sent.status === "ERROR") {
        const errDetail = sent.errorResult
          ? JSON.stringify(sent.errorResult.toXDR("base64"))
          : "sendTransaction returned ERROR";
        throw new Error(`Transaction rejected by RPC (${method}): ${errDetail}`);
      }

      const txHash = sent.hash;
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline) {
        const statusResp = await this.server.getTransaction(txHash);
        if (statusResp.status === rpc.Api.GetTransactionStatus.SUCCESS) {
          const decoded = statusResp.returnValue
            ? (scValToNative(statusResp.returnValue) as T)
            : (undefined as T);
          return {
            txHash,
            ledger: statusResp.ledger,
            stellarExpertUrl: stellarExpertTxUrl(txHash),
            result: decoded,
          };
        }
        if (statusResp.status === rpc.Api.GetTransactionStatus.FAILED) {
          throw new Error(`Transaction ${txHash} failed on-chain (${method})`);
        }
        await new Promise((r) => setTimeout(r, 1200));
      }

      throw new Error(`Timed out waiting for transaction ${txHash} (${method})`);
    });
  }

  // ---------------------------------------------------------------------------
  // Read Views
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

  async getAgentStatus(agentPublicKey = this.agentKeypair.publicKey()): Promise<AgentStatusView> {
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

  // ---------------------------------------------------------------------------
  // Agent Action (signed ONLY by Agent keypair)
  // ---------------------------------------------------------------------------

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
    }>(this.agentKeypair, "pay", [
      new Address(this.agentKeypair.publicKey()).toScVal(),
      new Address(merchantPublicKey).toScVal(),
      nativeToScVal(amountStroops, { type: "i128" }),
      nativeToScVal(resourceId, { type: "string" }),
    ]);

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

  // ---------------------------------------------------------------------------
  // Owner Control Actions (signed ONLY by Owner keypair)
  // ---------------------------------------------------------------------------

  async revokeAgent(): Promise<TxResult<void>> {
    return this.invokeWrite<void>(this.ownerKeypair, "revoke_agent", [
      new Address(this.agentKeypair.publicKey()).toScVal(),
    ]);
  }

  async reactivateAgent(): Promise<TxResult<void>> {
    return this.invokeWrite<void>(this.ownerKeypair, "reactivate_agent", [
      new Address(this.agentKeypair.publicKey()).toScVal(),
    ]);
  }

  async addMerchant(merchantPublicKey: string): Promise<TxResult<void>> {
    return this.invokeWrite<void>(this.ownerKeypair, "add_merchant", [
      new Address(this.agentKeypair.publicKey()).toScVal(),
      new Address(merchantPublicKey).toScVal(),
    ]);
  }

  async removeMerchant(merchantPublicKey: string): Promise<TxResult<void>> {
    return this.invokeWrite<void>(this.ownerKeypair, "remove_merchant", [
      new Address(this.agentKeypair.publicKey()).toScVal(),
      new Address(merchantPublicKey).toScVal(),
    ]);
  }

  async setPolicy(
    maxPerTx: bigint,
    dailyLimit: bigint,
    allowedMerchants: string[],
    active: boolean,
  ): Promise<TxResult<void>> {
    return this.invokeWrite<void>(this.ownerKeypair, "set_policy", [
      new Address(this.agentKeypair.publicKey()).toScVal(),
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
