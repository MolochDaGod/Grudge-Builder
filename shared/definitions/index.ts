export * from "./types";
export * from "./spells";
export * from "./skills";
export * from "./items";
export * from "./monsters";
export * from "./animations";
export * from "./dungeons";
export * from "./tier0Items";
export * from "./t0WeaponVisuals";
export * from "./raceElementStaffs";
// weaponArsenal.WeaponType ('polearm', no 'spear'/'fist') differs from types.WeaponType,
// which stays the barrel's WeaponType. Import the arsenal variant from "./weaponArsenal".
export {
  type ElementType,
  type WeaponHand,
  type WeaponAbility,
  type WeaponPassive,
  type WeaponArsenal,
  type TierProgression,
  type TierStats,
  type TierStatBonuses,
  TIER_STAT_BONUSES,
  T0_TIER_STATS,
  STANDARD_TIER_PROGRESSION,
  BLOODFEUD_BLADE,
  WEAPON_ARSENAL,
  type WeaponStatsAtTier,
  getWeaponStatsAtTier,
  getUnlockedPassives,
  getAbilityDamageAtTier,
  getTierStatBonuses,
  hasPassivesUnlocked,
  getTierUnlockDescription,
  type T0AbilityRestrictions,
  getAbilityRestrictionsForTier,
} from "./weaponArsenal";
export * from "./weaponPrefabCatalog";
export * from "./weaponTierVisuals";
// warlordsEntityPrefabs — file not present; do not re-export (breaks Vite import-analysis)
export * from "./buildSystem";
export * from "./survivalKitBuildCatalog";
export * from "./fantasyVillageBuildCatalog";
export * from "./iceBiomeCatalog";
export * from "./iceBiomeRecipes";
export * from "./modularAssetLibrary";
export * from "./warlordsEraAssets";
export * from "./homeIslandMines";
export * from "./homeIslandMountain";
export * from "./homeIslandNodeRules";
export * from "./ultimateFantasyRtsCatalog";
export * from "./ultimateFantasyRtsBuildPieces";
// medievalBattleScene.WarFactionId ('crimson' | 'azure' | ...) and its areFactionsHostile
// differ from factionHeroCampaign / lore; those keep the barrel names. Import the battle-scene
// variants from "./medievalBattleScene".
export {
  MEDIEVAL_BATTLE_SCENE_VERSION,
  MEDIEVAL_BATTLE_LOCAL_PATH,
  MEDIEVAL_BATTLE_CDN_PATH,
  type BattleSceneLayer,
  type WarRole,
  type WarUnitArchetype,
  PG_MAT_TO_ARCHETYPE,
  archetypeForPgMat,
  classifyBattleNodeName,
  parsePgMatId,
  WAR_SCENE_DEFAULTS,
} from "./medievalBattleScene";
export * from "./mapRegistry";
export * from "./skydomeCatalog";
export * from "./assassinationGroundsMap";
export * from "./havenShoreFoundation";
export * from "./buildHammer";
export * from "./campUnits";
export * from "./npcCamps";
export * from "./completeWorldMap";
export * from "./biomeEcosystemCatalog";
export * from "./etherealDestructionZone";
export * from "./coldBiomeAssets";
export * from "./floatingIslandBossAssets";
// volcanicClimb is re-exported from floatingIslandBossAssets (single path for index)
// Prefer: import { VOLCANIC_CLIMB, … } from '@shared/definitions/volcanicClimb' in climb code
export * from "./firewoodChop";
export * from "./pipSkullBossFight";
export * from "./lavaCaesarBossFight";
export * from "./seedContentContract";
// valheimStyleHarvest intentionally not re-exported until the module ships.
export * from "./biomeHarvestAssets";
export * from "./resolveAsset";
export * from "./terrainPackage";
export * from "./tutorialFlow";
export * from "./lobbyIslands";
export * from "./factionLobbyIslands";
export * from "./productionMapPackage";
export * from "./gameClock";
export * from "./warlordsProductionFlow";
export * from "./endGameMission";
export * from "./factionHeroCampaign";
export * from "./missionSystem";
export * from "./tutorialShipwreckScene";
export * from "./shipwreckScene";
export * from "./tutorialFirstSegment";
export * from "./injuredAnimPack";
export * from "./productionIntro";
export * from "./lore";
export * from "./heroCodex";
export * from "./warlordsSystemsCatalog";
export * from "./fabledZoneFoundation";
export * from "./grimoireCastSystem";
export * from "./rangerCastSystem";
export * from "./warriorCastSystem";
export * from "./statusEffects";
export * from "./statusMagicIndicators";
export * from "./supernovaImpactVfx";
export * from "./gameAudioCatalog";
export * from "./weaponAttachSystem";
// Terrain / water / deck / climb surface placement
export * from "./worldSurfaceLayers";
// Naming SSOT — ocean≡sea≡open water, play modes, weapon slots, UI surfaces
export * from "./namingSsot";
// Production combat profiles + full skill combat catalog
export * from "./productionWeaponCombat";
export * from "./weaponSkillCombatCatalog";
export * from "./hiddenMountainCity";
export * from "./sectorProductionContent";
export * from "./sectorRewritePipeline";
export * from "./sectorDossiers";

import { SPELLS, getSpell, getSpellByReferenceName, getSpellsBySchool, getSpellsByLevel } from "./spells";
import { SKILLS, getSkill, getSkillByReferenceName, getSkillsByWeapon, getSkillsByLevel } from "./skills";
import { ITEMS, getItem, getItemsByType, getItemsByRarity, getWeapons, getWeaponsByType } from "./items";
import { MONSTERS, getMonster, getMonstersByLevel, getBosses, getMonstersByWeakness } from "./monsters";
import { ANIMATION_CONFIGS, DAMAGE_TYPE_TO_EFFECT, getAnimationConfig, getEffectForDamageType } from "./animations";
import { TILES, DUNGEON_FLOORS, getTile, getDungeonFloor, getDungeonsByLevelRange, getBossFloors } from "./dungeons";
import { ALL_T0_ITEMS, getT0Item, getT0ItemsByType, getT0CraftableItems, getT0ItemsForT1Crafting } from "./tier0Items";
import type { AbilityDefinition, SpellDefinition, SkillDefinition, ItemDefinition, MonsterDefinition, EffectVisual, DamageType } from "./types";

export const GameDefinitions = {
  spells: {
    all: SPELLS,
    get: getSpell,
    byReferenceName: getSpellByReferenceName,
    bySchool: getSpellsBySchool,
    byLevel: getSpellsByLevel
  },
  skills: {
    all: SKILLS,
    get: getSkill,
    byReferenceName: getSkillByReferenceName,
    byWeapon: getSkillsByWeapon,
    byLevel: getSkillsByLevel
  },
  items: {
    all: ITEMS,
    get: getItem,
    byType: getItemsByType,
    byRarity: getItemsByRarity,
    weapons: getWeapons,
    weaponsByType: getWeaponsByType
  },
  monsters: {
    all: MONSTERS,
    get: getMonster,
    byLevel: getMonstersByLevel,
    bosses: getBosses,
    byWeakness: getMonstersByWeakness
  },
  animations: {
    configs: ANIMATION_CONFIGS,
    damageTypeToEffect: DAMAGE_TYPE_TO_EFFECT,
    getConfig: getAnimationConfig,
    getEffectForDamage: getEffectForDamageType
  },
  dungeons: {
    tiles: TILES,
    floors: DUNGEON_FLOORS,
    getTile,
    getFloor: getDungeonFloor,
    byLevelRange: getDungeonsByLevelRange,
    bossFloors: getBossFloors
  },
  tier0: {
    all: ALL_T0_ITEMS,
    get: getT0Item,
    byType: getT0ItemsByType,
    craftable: getT0CraftableItems,
    forT1Crafting: getT0ItemsForT1Crafting
  }
};

export function getAbilityById(id: string): AbilityDefinition | undefined {
  return getSpell(id) || getSkill(id);
}

export function getAbilityByReferenceName(referenceName: string): AbilityDefinition | undefined {
  return getSpellByReferenceName(referenceName) || getSkillByReferenceName(referenceName);
}

export function getEffectForAbility(ability: AbilityDefinition): EffectVisual {
  return ability.visualEffect;
}

export function getMonsterAbilities(monster: MonsterDefinition): AbilityDefinition[] {
  return monster.abilities
    .map(id => getAbilityById(id))
    .filter((a): a is AbilityDefinition => a !== undefined);
}

export function generateUUID(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

export function createCharacterId(): string {
  return `char_${generateUUID()}`;
}

export function createItemInstanceId(): string {
  return `item_inst_${generateUUID()}`;
}

export function createDungeonRunId(): string {
  return `run_${generateUUID()}`;
}

export function createCombatLogId(): string {
  return `combat_${generateUUID()}`;
}

export function createSaveId(): string {
  return `save_${generateUUID()}`;
}

export * from "./lobbyBakedMap";

export * from "./ingestAssetLayers";
export * from "./greatswordSamuraiCombat";
export * from "./dragonKoiCastVfx";
export * from "./spiritualSwords";
