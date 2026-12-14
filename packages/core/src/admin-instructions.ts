/**
 * Builders for the admin instructions: the two-step admin handover, the
 * scheduled attester rotation and migrate_config. Kept apart from
 * ./instructions.ts; test/admin-instructions.test.ts checks each against the
 * committed IDL.
 *
 * set_config semantics (programs/midpoint/src/instructions/admin.rs):
 *  - attester = a new key schedules it; it becomes the active attester
 *    ATTESTER_ROTATION_DELAY_SECS later. Until then the current key signs.
 *  - attester = the current attester cancels a scheduled rotation.
 *  - paused applies at once.
 *  - admin = a new key proposes it; that key then calls accept_admin.
 *  - admin = the current admin withdraws a proposal.
 */
import { discriminator, type Instruction, setConfig, SYSTEM_PROGRAM_ID } from "./instructions";
import { configPda } from "./pda";

/** Schedules `attester` as the next attester key. */
export function scheduleAttesterRotation(p: { programId: string; admin: string; attester: string }): Instruction {
  return setConfig({ programId: p.programId, admin: p.admin, attester: p.attester });
}

/** Cancels a scheduled rotation by naming the attester that is active now. */
export function cancelAttesterRotation(p: { programId: string; admin: string; currentAttester: string }): Instruction {
  return setConfig({ programId: p.programId, admin: p.admin, attester: p.currentAttester });
}

/** Proposes `newAdmin`; the handover completes when that key signs acceptAdmin. */
export function proposeAdmin(p: { programId: string; admin: string; newAdmin: string }): Instruction {
  return setConfig({ programId: p.programId, admin: p.admin, newAdmin: p.newAdmin });
}

/** accept_admin: the proposed admin takes over. */
export function acceptAdmin(p: { programId: string; newAdmin: string }): Instruction {
  return {
    programId: p.programId,
    keys: [
      { pubkey: p.newAdmin, isSigner: true, isWritable: false },
      { pubkey: configPda(p.programId)[0], isSigner: false, isWritable: true },
    ],
    data: discriminator("accept_admin"),
  };
}

/**
 * migrate_config: grows a Config written before the rotation fields existed
 * to the current size. The admin signs and pays the extra rent. Safe to send
 * again: on a migrated config it changes nothing.
 */
export function migrateConfig(p: { programId: string; admin: string }): Instruction {
  return {
    programId: p.programId,
    keys: [
      { pubkey: p.admin, isSigner: true, isWritable: true },
      { pubkey: configPda(p.programId)[0], isSigner: false, isWritable: true },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: discriminator("migrate_config"),
  };
}
