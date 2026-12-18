import { readFileSync } from "node:fs";
import {
  Cl,
  Codec,
  createClient,
  mnemonicToAccount,
  Pc,
  TxRejectedError,
  type Client,
} from "@jannik-stacks/kit";
import { simnetNetwork, simnetSession } from "@jannik-stacks/kit/testing";
import "@jannik-stacks/kit/vitest";
import { Cl as UpstreamCl } from "@stacks/transactions";
import { beforeEach, describe, expect, it } from "vitest";
import { counter } from "./contracts";

/*
  The same counter contract as counter.test.ts, driven through Stacks Kit.

  `simnet.callPublicFn` applies a call unsigned. The kit client signs a real
  transaction, pays a fee and broadcasts it, so simnet checks the signature,
  the nonce, the fee and the post conditions. Failures show up on the receipt.
*/

// Signing accounts come from the mnemonics Clarinet uses in settings/Devnet.toml.
const devnetToml = readFileSync(
  new URL("../settings/Devnet.toml", import.meta.url),
  "utf8",
);
const accountFromDevnet = (name: string) => {
  const match = devnetToml.match(
    new RegExp(`\\[accounts\\.${name}\\][^\\[]*?mnemonic\\s*=\\s*"([^"]+)"`),
  );
  if (!match) throw new Error(`no mnemonic for ${name} in settings/Devnet.toml`);
  return mnemonicToAccount(match[1], { network: "testnet" });
};

const deployer = accountFromDevnet("deployer");
const wallet1 = accountFromDevnet("wallet_1");
const wallet2 = accountFromDevnet("wallet_2");

// The simnet deployment plan calls increment once, so count starts at 1
const initialCount = 1;
const cost = 10n;

interface Receipt {
  tx_status: string;
  tx_result: { hex: string; repr: string };
  fee_rate: string;
  vm_error: string | null;
}

let client: Client;

beforeEach(() => {
  client = createClient({ network: simnetNetwork(simnetSession(simnet)) });
});

const success = async (txid: string) =>
  (await client.waitForTx(txid)) as unknown as Receipt;

const failure = async (txid: string) => {
  const error = await client.waitForTx(txid).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(TxRejectedError);
  return (error as TxRejectedError).reason as Receipt;
};

const resultOf = (receipt: Receipt) =>
  Codec.Raw.ClarityValue.decode(receipt.tx_result.hex);

const readCount = () =>
  client.read(counter.getCount(), { sender: wallet1.address });

const balanceOf = (address: string) => client.getBalance({ address });

describe("accounts", () => {
  it("derives the Clarinet accounts from the Devnet.toml mnemonics", () => {
    const accounts = simnet.getAccounts();
    expect(deployer.address).toBe(simnet.deployer);
    expect(wallet1.address).toBe(accounts.get("wallet_1"));
    expect(wallet2.address).toBe(accounts.get("wallet_2"));
  });
});

describe("<get-count> through the kit", () => {
  it("reads the count as a typed Clarity value", async () => {
    const count = await readCount();
    expect(count).toBeUint(initialCount);
    expect(count).toEqual({ type: "uint", value: BigInt(initialCount) });
  });

  it("targets the simnet entry of the generated address map", () => {
    expect(counter.getCount().contract).toEqual({
      simnet: `${simnet.deployer}.counter`,
      devnet: `${simnet.deployer}.counter`,
    });
  });
});

describe("<increment> through the kit", () => {
  it("aborts without a post condition, since the default mode is deny", async () => {
    const before = await balanceOf(wallet1.address);

    const { txid } = await client.call(counter.increment(), {
      account: wallet1,
    });
    const receipt = await failure(txid);

    expect(receipt.tx_status).toBe("abort_by_post_condition");
    expect(await readCount()).toBeUint(initialCount);
    // the transaction was mined, so the fee is charged but the transfer is not
    expect(await balanceOf(wallet1.address)).toBe(
      before - BigInt(receipt.fee_rate),
    );
  });

  it("succeeds with a post condition covering the STX it moves", async () => {
    const senderBefore = await balanceOf(wallet1.address);
    const ownerBefore = await balanceOf(deployer.address);

    const { txid } = await client.call(counter.increment(), {
      account: wallet1,
      postConditions: [Pc.principal(wallet1.address).willSendEq(cost).ustx()],
    });
    const receipt = await success(txid);

    expect(receipt.tx_status).toBe("success");
    expect(resultOf(receipt)).toBeOk(Cl.bool(true));
    expect(await readCount()).toBeUint(initialCount + 1);
    expect(await balanceOf(wallet1.address)).toBe(
      senderBefore - cost - BigInt(receipt.fee_rate),
    );
    expect(await balanceOf(deployer.address)).toBe(ownerBefore + cost);
  });
});

describe("<add> through the kit", () => {
  it("adds a typed uint argument", async () => {
    const { txid } = await client.call(counter.add({ n: 3n }), {
      account: wallet1,
      postConditions: [
        Pc.principal(wallet1.address).willSendEq(3n * cost).ustx(),
      ],
    });
    expect(resultOf(await success(txid))).toBeOk(Cl.bool(true));
    expect(await readCount()).toBeUint(initialCount + 3);
  });

  it("rejects an argument of the wrong type before anything is sent", () => {
    // @ts-expect-error n is a uint, not a bool
    expect(() => counter.add({ n: true })).toThrow();
    // uint inputs are typed number | bigint | string, so a non-numeric
    // string compiles and only fails here, at encode time
    expect(() => counter.add({ n: "three" })).toThrow();
  });

  it("surfaces the contract's (err u1002) when n is too low", async () => {
    const { txid } = await client.call(counter.add({ n: 1n }), {
      account: wallet1,
    });
    const receipt = await failure(txid);
    expect(receipt.tx_status).toBe("abort_by_response");
    expect(resultOf(receipt)).toBeErr(Cl.uint(1002));
  });
});

describe("<decrement> through the kit", () => {
  it("surfaces (err u1001) through the receipt when the count is zero", async () => {
    for (let i = 0; i < initialCount; i++) {
      const { txid } = await client.call(counter.decrement(), {
        account: wallet1,
      });
      await success(txid);
    }
    expect(await readCount()).toBeUint(0);

    const { txid } = await client.call(counter.decrement(), {
      account: wallet1,
    });
    const receipt = await failure(txid);

    expect(receipt.tx_status).toBe("abort_by_response");
    expect(receipt.vm_error).toBeNull();
    expect(receipt.tx_result.repr).toBe("(err u1001)");
    expect(resultOf(receipt)).toBeErr(Cl.uint(1001));
  });
});

describe("admin rule with real signatures", () => {
  it("lets the deployer's signed transaction update the cost", async () => {
    const { txid } = await client.call(counter.setCost({ newCost: 20n }), {
      account: deployer,
    });
    expect(resultOf(await success(txid))).toBeOk(Cl.bool(true));
    expect(simnet.getDataVar("counter", "cost")).toBeUint(20);
  });

  it("rejects set-cost signed by a non-admin with (err u1003)", async () => {
    const { txid } = await client.call(counter.setCost({ newCost: 20n }), {
      account: wallet1,
    });
    const receipt = await failure(txid);

    expect(receipt.tx_status).toBe("abort_by_response");
    expect(resultOf(receipt)).toBeErr(Cl.uint(1003));
    expect(simnet.getDataVar("counter", "cost")).toBeUint(cost);
  });
});

describe("mixing simnet.* and the kit client", () => {
  it("seeds state with callPublicFn and asserts through the kit", async () => {
    const seeded = simnet.callPublicFn(
      "counter",
      "add",
      [UpstreamCl.uint(5)],
      wallet1.address,
    );
    expect(seeded.result).toBeOk(UpstreamCl.bool(true));
    expect(await readCount()).toBeUint(initialCount + 5);

    const { txid } = await client.call(counter.increment(), {
      account: wallet2,
      postConditions: [Pc.principal(wallet2.address).willSendEq(cost).ustx()],
    });
    await success(txid);

    expect(await readCount()).toBeUint(initialCount + 6);
    expect(simnet.getDataVar("counter", "count")).toBeUint(initialCount + 6);
  });
});
