/**
 * Weapon move sets for the Bip001 race kits.
 *
 * Each weapon has one GLB on the arcade's host that holds all its moves under the same
 * names: attack1-3, combo1-2, skill1-3, heavy, ultimate, idle, walk, run ... The clips are
 * rotation-only and already on Bip001, so they bind to the race kits as they are.
 * The older Mixamo weapon clips don't: their bones are called Hips and Spine.
 *
 * Source: github.com/MolochDaGod/grudgexspawn (_build/library). weaponMoveSets.json is a
 * short copy of https://games.grudge-studio.com/movesets.json:
 *   { set: { moves: { name: [seconds, loops, [seconds at which it lands]] }, skills: { skillId: move } } }
 */
import type { PlaybackSlot } from "@shared/animation/types";
import type { AnimState3D, AnimationDef, WeaponType } from "@/lib/modelManifest";
import data from "./weaponMoveSets.json";

export const MOVE_SET_HOST = "https://games.grudge-studio.com";

type RawMove = [seconds: number, loops: number, hits: number[]];
interface RawSet {
  moves: Record<string, RawMove>;
  skills: Record<string, string>;
}
const SETS = data as unknown as Record<string, RawSet>;
const has = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);

/** Which set each Warlords weapon type uses. */
export const WEAPON_MOVE_SET: Record<WeaponType, string> = {
  sword: "sword",
  axe: "axe",
  dagger: "dagger",
  hammer1h: "mace",
  mace: "mace",
  greatsword: "greatsword",
  greataxe: "greataxe",
  hammer2h: "hammer",
  spear: "spear",
  bow: "bow",
  longbow: "bow",
  crossbow: "crossbow",
  gun: "rifle",
  "fire-staff": "staff",
  "frost-staff": "staff",
  "nature-staff": "staff",
  "holy-staff": "staff",
  "arcane-staff": "staff",
  "lightning-staff": "staff",
  magic: "staff",
  "fire-tome": "tome",
  "frost-tome": "tome",
  "nature-tome": "tome",
  "holy-tome": "tome",
  "arcane-tome": "tome",
  "lightning-tome": "tome",
  "sword-shield": "sword-shield",
  unarmed: "unarmed",
};

/** The game's state names, and the moves that can fill each one. The first one a set has wins. */
const STATE_MOVES: Record<AnimState3D, string[]> = {
  idle: ["idle"],
  walk: ["walk"],
  run: ["run"],
  attack1: ["attack1"],
  attack2: ["attack2"],
  attack3: ["attack3"],
  slash1: ["combo1"],
  slash2: ["combo2", "heavy"],
  special: ["skill1"],
  cast: ["cast", "skill2"],
  block: ["block"],
  blockIdle: ["blockIdle"],
  kick: ["kick"],
  draw: ["draw"],
  impact: ["hit1"],
  death: ["death1"],
  jump: ["jump"],
  crouch: ["crouch"],
  dodge: ["roll"],
};

const COMBAT_SLOTS: Partial<Record<PlaybackSlot, AnimState3D>> = {
  attack: "attack1",
  attack2: "attack2",
  attack3: "attack3",
  slash1: "slash1",
  slash2: "slash2",
  special: "special",
  cast: "cast",
  block: "block",
  block_idle: "blockIdle",
  kick: "kick",
  draw: "draw",
};

export interface WeaponMove {
  /** GLB address with the clip's name after the #. loadAnimationClip understands it. */
  file: string;
  seconds: number;
  loop: boolean;
  /** Seconds after the start at which the move lands. */
  hits: number[];
}

/** One move of a weapon by name (attack1, skill2, ultimate ...). Shared moves come from the base set. */
export function getWeaponMove(weaponType: WeaponType, move: string): WeaponMove | null {
  const own = WEAPON_MOVE_SET[weaponType] ?? "sword";
  const set = [own, "base"].find((id) => has(SETS[id].moves, move));
  if (!set) return null;
  const [seconds, loops, hits] = SETS[set].moves[move];
  return { file: `${MOVE_SET_HOST}/grudge-set-${set}.glb#${move}`, seconds, loop: loops === 1, hits };
}

/** The move a weapon skill plays, by its id in the skill tree (sword_blood_rush ...). */
export function getSkillMove(weaponType: WeaponType, skillId: string): WeaponMove | null {
  const skills = SETS[WEAPON_MOVE_SET[weaponType] ?? "sword"].skills;
  return has(skills, skillId) ? getWeaponMove(weaponType, skills[skillId]) : null;
}

const built = new Map<string, Partial<Record<AnimState3D, AnimationDef>>>();

/** Same shape as WEAPON_ANIMATION_SETS, for characters on the Bip001 skeleton. */
export function getBip001AnimationSet(
  weaponType: WeaponType,
): Partial<Record<AnimState3D, AnimationDef>> {
  const key = WEAPON_MOVE_SET[weaponType] ?? "sword";
  const ready = built.get(key);
  if (ready) return ready;
  const out: Partial<Record<AnimState3D, AnimationDef>> = {};
  for (const [state, moves] of Object.entries(STATE_MOVES) as [AnimState3D, string[]][]) {
    for (const name of moves) {
      const move = getWeaponMove(weaponType, name);
      if (!move) continue;
      out[state] = { file: move.file, loop: move.loop };
      break;
    }
  }
  built.set(key, out);
  return out;
}

/** The fighting moves for the player's AnimationManager. Walking, swimming and climbing stay with bip001DrcAnims. */
export function buildWeaponCombatLoadMap(
  weaponType: WeaponType,
): Partial<Record<PlaybackSlot, string>> {
  const set = getBip001AnimationSet(weaponType);
  const out: Partial<Record<PlaybackSlot, string>> = {};
  for (const [slot, state] of Object.entries(COMBAT_SLOTS) as [PlaybackSlot, AnimState3D][]) {
    const def = set[state];
    if (def) out[slot] = def.file;
  }
  return out;
}
