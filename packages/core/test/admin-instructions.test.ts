/**
 * The admin instruction builders against the committed IDL
 * (packages/core/idl/midpoint.json, the `anchor build` output).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { acceptAdmin, cancelAttesterRotation, migrateConfig, proposeAdmin, scheduleAttesterRotation } from "../src/admin-instructions";
import { base58Encode } from "../src/base58";
import { discriminator, type Instruction, setConfig } from "../src/instructions";
import { configPda } from "../src/pda";

interface IdlAccount {
  name: string;
  writable?: boolean;
  signer?: boolean;
  address?: string;
}
interface Idl {
  address: string;
  instructions: { name: string; discriminator: number[]; accounts: IdlAccount[]; args: { name: string }[] }[];
}
const idl = JSON.parse(readFileSync(fileURLToPath(new URL("../idl/midpoint.json", import.meta.url)), "utf8")) as Idl;
const PROGRAM = idl.address;
const ADDR = (n: number) => base58Encode(new Uint8Array(32).fill(n));

function expectAccountsMatchIdl(name: string, built: Instruction): void {
  const def = idl.instructions.find((i) => i.name === name);
  if (!def) throw new Error(`${name} is not in the IDL`);
  expect(built.programId).toBe(PROGRAM);
  expect([...discriminator(name)]).toEqual(def.discriminator);
  expect(built.keys).toHaveLength(def.accounts.length);
  def.accounts.forEach((a, i) => {
    const k = built.keys[i]!;
    expect({ name: a.name, w: k.isWritable, s: k.isSigner }).toEqual({ name: a.name, w: !!a.writable, s: !!a.signer });
    if (a.address) expect({ name: a.name, pubkey: k.pubkey }).toEqual({ name: a.name, pubkey: a.address });
  });
}

describe("admin instructions match the IDL", () => {
  it("accept_admin", () => {
    const built = acceptAdmin({ programId: PROGRAM, newAdmin: ADDR(1) });
    expectAccountsMatchIdl("accept_admin", built);
    expect(idl.instructions.find((i) => i.name === "accept_admin")!.args).toEqual([]);
    expect([...built.data]).toEqual([...discriminator("accept_admin")]);
    expect(built.keys[0]!.pubkey).toBe(ADDR(1));
    expect(built.keys[1]!.pubkey).toBe(configPda(PROGRAM)[0]);
  });

  it("migrate_config", () => {
    const built = migrateConfig({ programId: PROGRAM, admin: ADDR(2) });
    expectAccountsMatchIdl("migrate_config", built);
    expect(idl.instructions.find((i) => i.name === "migrate_config")!.args).toEqual([]);
    expect([...built.data]).toEqual([...discriminator("migrate_config")]);
    expect(built.keys[0]!.pubkey).toBe(ADDR(2));
    expect(built.keys[1]!.pubkey).toBe(configPda(PROGRAM)[0]);
  });

  it("the set_config wrappers set exactly one option", () => {
    expect(scheduleAttesterRotation({ programId: PROGRAM, admin: ADDR(1), attester: ADDR(5) })).toEqual(
      setConfig({ programId: PROGRAM, admin: ADDR(1), attester: ADDR(5) }),
    );
    expect(cancelAttesterRotation({ programId: PROGRAM, admin: ADDR(1), currentAttester: ADDR(6) })).toEqual(
      setConfig({ programId: PROGRAM, admin: ADDR(1), attester: ADDR(6) }),
    );
    expect(proposeAdmin({ programId: PROGRAM, admin: ADDR(1), newAdmin: ADDR(7) })).toEqual(
      setConfig({ programId: PROGRAM, admin: ADDR(1), newAdmin: ADDR(7) }),
    );
    expect(idl.instructions.find((i) => i.name === "set_config")!.args.map((a) => a.name)).toEqual(["attester", "paused", "admin"]);
  });
});
