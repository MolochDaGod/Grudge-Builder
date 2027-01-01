import { beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";

const loadGltfCached = vi.hoisted(() => vi.fn());
vi.mock("@/lib/three/SharedGltfPipeline", async (original) => ({
  ...(await original<typeof import("@/lib/three/SharedGltfPipeline")>()),
  getSharedGltfLoader: () => ({}), // the real one starts fetching its decoder
  loadGltfCached,
}));

import { clearModelCache, loadAnimationClip } from "@/lib/modelLoader";
import { MODEL_MANIFEST, WEAPON_ANIM_CATEGORY, getAnimationSet, resolveModelUrl, type WeaponType } from "@/lib/modelManifest";
import { getSkillMove, getWeaponMove } from "./weaponMoveSets";
import data from "./weaponMoveSets.json";

const WEAPONS = Object.keys(WEAPON_ANIM_CATEGORY) as WeaponType[];

describe("weapon move sets", () => {
  it.each(WEAPONS)("%s has everything a race kit needs", (weapon) => {
    const set = getAnimationSet(weapon, "bip001");
    for (const state of ["idle", "walk", "run", "attack1", "attack2", "attack3", "slash1", "special", "cast", "block", "death", "impact", "jump", "dodge"] as const) {
      expect(set[state]?.file, state).toMatch(/^https:\/\/games\.grudge-studio\.com\/grudge-set-[\w-]+\.glb#\w+$/);
    }
    expect(set.idle!.loop && set.walk!.loop && set.run!.loop).toBe(true);
    expect(set.attack1!.loop || set.death!.loop).toBe(false);
    for (const name of ["attack1", "attack2", "attack3", "combo1", "skill1", "skill2", "skill3", "ultimate"]) {
      const move = getWeaponMove(weapon, name)!;
      expect(move.hits.length, name).toBeGreaterThan(0);
      expect(Math.max(...move.hits), name).toBeLessThanOrEqual(move.seconds);
    }
  });

  it("only changes characters on the Bip001 skeleton", () => {
    expect(getAnimationSet("sword").attack1!.file).not.toContain("#");
    expect(getAnimationSet("sword", "mixamo-24")).toBe(getAnimationSet("sword"));
    expect(getAnimationSet(MODEL_MANIFEST.elf.weaponType, MODEL_MANIFEST.elf.skeleton).attack1!.file).toContain("grudge-set-bow.glb#attack1");
  });

  it("finds a move for every gun skill, from the rifle it holds", () => {
    const ids = Object.keys(data.pistol.skills);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(getSkillMove("gun", id)?.file, id).toContain("grudge-set-rifle.glb#");
  });

  it("gives a skill its move, and nothing for a skill or move it doesn't know", () => {
    expect(getSkillMove("sword", "sword_blood_rush")!.file).toContain("#skill1");
    expect(getSkillMove("sword", "constructor")).toBeNull();
    expect(getWeaponMove("sword", "constructor")).toBeNull();
  });
});

describe("loading one clip out of a set", () => {
  const clip = (name: string) =>
    new THREE.AnimationClip(name, 1, [new THREE.QuaternionKeyframeTrack("Bip001_Pelvis.quaternion", [0, 1], [0, 0, 0, 1, 0, 0, 1, 0])]);

  beforeEach(() => {
    clearModelCache();
    loadGltfCached.mockReset().mockResolvedValue({ animations: [clip("attack1"), clip("skill1")] });
  });

  it("picks the clip named after the # and keeps its bones", async () => {
    const file = getWeaponMove("sword", "skill1")!.file;
    const got = await loadAnimationClip(resolveModelUrl(file));
    expect(got!.name).toBe("skill1");
    expect(got!.tracks[0].name).toBe("Bip001_Pelvis.quaternion");
    expect(loadGltfCached.mock.calls[0][0]).toBe("https://games.grudge-studio.com/grudge-set-sword.glb");
    expect((await loadAnimationClip(getWeaponMove("sword", "attack1")!.file))!.name).toBe("attack1");
  });

  it("still takes the first clip without a #, and null for a name that isn't there", async () => {
    expect((await loadAnimationClip("/models/x.glb"))!.name).toBe("attack1");
    expect(await loadAnimationClip("https://games.grudge-studio.com/grudge-set-sword.glb#nope")).toBeNull();
  });
});
