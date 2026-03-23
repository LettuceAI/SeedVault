import { getContext, extension_settings } from "../../../extensions.js";
import { createOrEditCharacter, getRequestHeaders } from "../../../../script.js";
import { getPresetManager } from "../../../preset-manager.js";
import { system_prompts } from "../../../sysprompt.js";
import { updateWorldInfoList } from "../../../world-info.js";
import {
  download,
  getBase64Async,
  getFileExtension,
  saveBase64AsFile,
  urlContentToDataUri,
} from "../../../utils.js";
import { t } from "../../../i18n.js";

export { MODULE_NAME };

const MODULE_NAME = "SeedVault";
const SETTINGS_KEY = "seedvault";
const BG_METADATA_KEY = "custom_background";
const LIST_METADATA_KEY = "chat_backgrounds";
const DEFAULT_SETTINGS = {
  lastLorebook: "",
  lastSystemPrompt: "",
};

function ensureSettings() {
  if (!extension_settings[SETTINGS_KEY] || typeof extension_settings[SETTINGS_KEY] !== "object") {
    extension_settings[SETTINGS_KEY] = structuredClone(DEFAULT_SETTINGS);
  }

  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    if (extension_settings[SETTINGS_KEY][key] === undefined) {
      extension_settings[SETTINGS_KEY][key] = value;
    }
  }
}

function getSettings() {
  ensureSettings();
  return extension_settings[SETTINGS_KEY];
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function slugify(value) {
  return (
    String(value || "card")
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/[\s_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase() || "card"
  );
}

function getExtensionNamespace(card, key) {
  if (!isPlainObject(card?.extensions)) {
    return {};
  }

  return isPlainObject(card.extensions[key]) ? card.extensions[key] : {};
}

function dataUriToInlineBase64Asset(dataUri) {
  if (typeof dataUri !== "string" || !dataUri.startsWith("data:")) {
    return null;
  }

  const match = dataUri.match(/^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,(.+)$/i);
  if (!match) {
    return null;
  }

  return {
    type: "inline_base64",
    mimeType: match[1] || "image/png",
    data: match[2],
  };
}

function cssUrlToPath(value) {
  if (typeof value !== "string") {
    return "";
  }

  const match = value.match(/^url\((['"]?)(.+?)\1\)$/i);
  return match ? match[2] : value;
}

function buildCharacterDefinitions(data) {
  const sections = [
    ["Personality", data.personality],
    ["Example Messages", data.mes_example],
    ["Creator Notes", data.creator_notes],
    ["Post History Instructions", data.post_history_instructions],
  ].filter(([, content]) => typeof content === "string" && content.trim().length > 0);

  return sections.map(([title, content]) => `## ${title}\n${content.trim()}`).join("\n\n");
}

function uniqueNonEmptyStrings(values) {
  const seen = new Set();
  const result = [];

  for (const value of values) {
    if (typeof value !== "string") {
      continue;
    }

    const normalized = value.trim();
    if (!normalized || seen.has(normalized)) {
      continue;
    }

    seen.add(normalized);
    result.push(normalized);
  }

  return result;
}

function buildSceneFromStData(data, exportTime) {
  const openings = uniqueNonEmptyStrings([
    data.first_mes || "",
    ...(Array.isArray(data.alternate_greetings) ? data.alternate_greetings : []),
  ]);

  if (openings.length === 0) {
    return null;
  }

  const [content, ...variants] = openings;
  const scene = {
    id: "default-scene",
    content,
    createdAt: exportTime,
    selectedVariant: 0,
  };

  if (variants.length > 0) {
    scene.variants = variants.map((variantContent, index) => ({
      id: `scene-variant-${index + 1}`,
      content: variantContent,
      createdAt: exportTime + index + 1,
    }));
  }

  return scene;
}

function collectCharacterSources(rawCard) {
  const sources = new Set();
  const extensions = rawCard?.data?.extensions ?? {};

  if (typeof extensions.source_url === "string" && extensions.source_url) {
    sources.add(extensions.source_url);
  }

  if (Array.isArray(extensions?.risuai?.source)) {
    extensions.risuai.source.filter(Boolean).forEach((source) => sources.add(source));
  }

  return Array.from(sources);
}

function getCurrentCharacterStub() {
  const context = getContext();
  if (context.groupId || context.characterId == null) {
    return null;
  }

  return context.characters?.[context.characterId] ?? null;
}

async function fetchJson(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: getRequestHeaders(),
    body: JSON.stringify(body ?? {}),
  });

  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`);
  }

  return await response.json();
}

async function fetchCurrentCharacter() {
  const stub = getCurrentCharacterStub();
  if (!stub?.avatar) {
    throw new Error("No active character selected");
  }

  return await fetchJson("/api/characters/get", { avatar_url: stub.avatar });
}

async function fetchCharacterAvatarDataUri(avatarUrl) {
  return await urlContentToDataUri(`/characters/${encodeURIComponent(avatarUrl)}`);
}

async function fetchCurrentChatBackgroundDataUri() {
  const context = getContext();
  const backgroundUrl = cssUrlToPath(context.chatMetadata?.[BG_METADATA_KEY]);

  if (!backgroundUrl) {
    return null;
  }

  return await urlContentToDataUri(backgroundUrl);
}

async function fetchLorebookList() {
  return await fetchJson("/api/worldinfo/list");
}

async function fetchLorebook(name) {
  return await fetchJson("/api/worldinfo/get", { name });
}

function buildUecCharacterCard(character, avatarDataUri, chatBackgroundDataUri) {
  const rawCard = isPlainObject(character?.json_data)
    ? character.json_data
    : (() => {
        try {
          return JSON.parse(character?.json_data || "{}");
        } catch {
          return {};
        }
      })();
  const data = character?.data ?? rawCard?.data ?? {};
  const exportTime = Date.now();
  const id = String(character.avatar || character.name || data.name || exportTime).replace(
    /\.png$/i,
    "",
  );
  const scene = buildSceneFromStData(
    {
      first_mes: data.first_mes || character.first_mes || "",
      alternate_greetings: Array.isArray(data.alternate_greetings) ? data.alternate_greetings : [],
    },
    exportTime,
  );

  return {
    schema: { name: "UEC", version: "2.0" },
    kind: "character",
    payload: {
      id,
      name: data.name || character.name || "Unnamed Character",
      description: data.description || character.description || "",
      avatar: dataUriToInlineBase64Asset(avatarDataUri) || null,
      chatBackground: dataUriToInlineBase64Asset(chatBackgroundDataUri) || null,
      definitions: buildCharacterDefinitions({
        personality: data.personality || character.personality || "",
        mes_example: data.mes_example || character.mes_example || "",
        creator_notes: data.creator_notes || character.creatorcomment || "",
        post_history_instructions: data.post_history_instructions || "",
      }),
      tags: Array.isArray(data.tags)
        ? data.tags
        : Array.isArray(character.tags)
          ? character.tags
          : [],
      scene,
      systemPrompt: data.system_prompt || "",
      creator: data.creator || "",
      creatorNotes: data.creator_notes || character.creatorcomment || "",
      source: collectCharacterSources(rawCard),
      characterBook: data.character_book || null,
      createdAt: exportTime,
      updatedAt: exportTime,
    },
    app_specific_settings: {},
    meta: {
      authors: ["SillyTavern"],
      createdAt: exportTime,
      updatedAt: exportTime,
      source: rawCard?.data?.extensions?.source_url || "",
      tags: ["sillytavern", "character"],
    },
    extensions: {
      "com.sillytavern.character": {
        rawCard,
        personality: data.personality || character.personality || "",
        first_mes: data.first_mes || character.first_mes || "",
        mes_example: data.mes_example || character.mes_example || "",
        creator_notes: data.creator_notes || character.creatorcomment || "",
        post_history_instructions: data.post_history_instructions || "",
        scenario: data.scenario || character.scenario || "",
        alternate_greetings: Array.isArray(data.alternate_greetings)
          ? data.alternate_greetings
          : [],
        talkativeness: data?.extensions?.talkativeness ?? null,
        world: data?.extensions?.world ?? "",
        depth_prompt: data?.extensions?.depth_prompt ?? null,
      },
    },
  };
}

function sortWorldEntries(entries) {
  return Object.values(entries || {}).sort((a, b) => {
    const left = Number(a?.displayIndex ?? a?.uid ?? 0);
    const right = Number(b?.displayIndex ?? b?.uid ?? 0);
    return left - right;
  });
}

function buildUscLorebookCard(name, worldInfo) {
  const exportTime = Date.now();
  const entryExtras = {};
  const payloadEntries = sortWorldEntries(worldInfo.entries).map((entry, index) => {
    const entryId = String(entry.uid ?? index);
    entryExtras[entryId] = {
      keysecondary: Array.isArray(entry.keysecondary) ? entry.keysecondary : [],
      position: entry.position ?? 0,
      addMemo: entry.addMemo ?? true,
      group: entry.group ?? "",
      groupOverride: entry.groupOverride ?? false,
      groupWeight: entry.groupWeight ?? 100,
      sticky: entry.sticky ?? 0,
      cooldown: entry.cooldown ?? 0,
      delay: entry.delay ?? 0,
      probability: entry.probability ?? 100,
      depth: entry.depth ?? 4,
      useProbability: entry.useProbability ?? false,
      role: entry.role ?? null,
      vectorized: entry.vectorized ?? false,
      excludeRecursion: entry.excludeRecursion ?? false,
      preventRecursion: entry.preventRecursion ?? false,
      delayUntilRecursion: entry.delayUntilRecursion ?? false,
      scanDepth: entry.scanDepth ?? null,
      matchWholeWords: entry.matchWholeWords ?? null,
      useGroupScoring: entry.useGroupScoring ?? null,
      automationId: entry.automationId ?? "",
    };

    return {
      id: entryId,
      title: entry.comment || `Entry ${index + 1}`,
      enabled: entry.disable !== true,
      alwaysActive: !!entry.constant,
      keywords: Array.isArray(entry.key) ? entry.key : [],
      caseSensitive: entry.caseSensitive ?? false,
      content: entry.content || "",
      priority: Number(entry.order ?? 100),
      displayOrder: Number(entry.displayIndex ?? index),
      createdAt: exportTime,
      updatedAt: exportTime,
    };
  });

  return {
    schema: { name: "USC", version: "1.0" },
    kind: "lorebook",
    payload: {
      id: slugify(name),
      name,
      entries: payloadEntries,
      createdAt: exportTime,
      updatedAt: exportTime,
    },
    app_specific_settings: {},
    meta: {
      authors: ["SillyTavern"],
      createdAt: exportTime,
      updatedAt: exportTime,
      tags: ["sillytavern", "lorebook"],
    },
    extensions: {
      "com.sillytavern.worldinfo": {
        originalData: worldInfo,
        entryExtras,
      },
    },
  };
}

function buildUscSystemPromptCard(prompt) {
  const exportTime = Date.now();

  return {
    schema: { name: "USC", version: "1.0" },
    kind: "system_prompt_template",
    payload: {
      id: slugify(prompt.name),
      name: prompt.name,
      scope: "appWide",
      content: prompt.content || "",
      createdAt: exportTime,
      updatedAt: exportTime,
    },
    app_specific_settings: {},
    meta: {
      authors: ["SillyTavern"],
      createdAt: exportTime,
      updatedAt: exportTime,
      tags: ["sillytavern", "system-prompt"],
    },
    extensions: {
      "com.sillytavern.sysprompt": {
        rawPreset: prompt,
        post_history: prompt.post_history || "",
      },
    },
  };
}

function extractOpeningMessagesFromUec(payload) {
  const openings = {
    first_mes: "",
    alternate_greetings: [],
  };

  if (isPlainObject(payload.scene)) {
    const baseContent =
      typeof payload.scene.content === "string" ? payload.scene.content.trim() : "";
    const variants = Array.isArray(payload.scene.variants) ? payload.scene.variants : [];
    const selectedVariant =
      typeof payload.scene.selectedVariant === "string"
        ? variants.find((variant) => variant?.id === payload.scene.selectedVariant)
        : null;

    openings.first_mes =
      typeof selectedVariant?.content === "string" && selectedVariant.content.trim()
        ? selectedVariant.content.trim()
        : baseContent;
    openings.alternate_greetings = uniqueNonEmptyStrings([
      selectedVariant ? baseContent : "",
      ...variants
        .filter((variant) => variant?.id !== selectedVariant?.id)
        .map((variant) => variant?.content),
    ]);

    return openings;
  }

  if (Array.isArray(payload.scenes) && payload.scenes.length > 0) {
    const preferred =
      payload.scenes.find((scene) => scene?.id === payload.defaultSceneId) || payload.scenes[0];
    const selectedVariant =
      Array.isArray(preferred?.variants) && typeof preferred?.selectedVariantId === "string"
        ? preferred.variants.find((variant) => variant?.id === preferred.selectedVariantId)
        : null;

    openings.first_mes =
      typeof selectedVariant?.content === "string" && selectedVariant.content.trim()
        ? selectedVariant.content.trim()
        : typeof preferred?.content === "string"
          ? preferred.content.trim()
          : "";
    openings.alternate_greetings = uniqueNonEmptyStrings([
      selectedVariant ? preferred?.content : "",
      ...payload.scenes
        .filter((scene) => scene?.id !== preferred?.id)
        .map((scene) => scene?.content),
      ...(Array.isArray(preferred?.variants)
        ? preferred.variants
            .filter((variant) => variant?.id !== selectedVariant?.id)
            .map((variant) => variant?.content)
        : []),
    ]);
  }

  return openings;
}

function buildStRawCardFromUec(card) {
  const payload = isPlainObject(card?.payload) ? card.payload : {};
  const stExt = getExtensionNamespace(card, "com.sillytavern.character");
  const rawCard = structuredClone(isPlainObject(stExt.rawCard) ? stExt.rawCard : {});
  const definitions = typeof payload.definitions === "string" ? payload.definitions.trim() : "";
  const openings = extractOpeningMessagesFromUec(payload);

  rawCard.spec = "chara_card_v2";
  rawCard.spec_version = "2.0";
  rawCard.name = payload.name || rawCard.name || "Imported Character";
  rawCard.description = payload.description || rawCard.description || "";
  rawCard.personality = stExt.personality || rawCard.personality || "";
  rawCard.scenario = stExt.scenario || rawCard.scenario || "";
  rawCard.first_mes = stExt.first_mes || openings.first_mes || rawCard.first_mes || "";
  rawCard.mes_example = stExt.mes_example || rawCard.mes_example || "";
  rawCard.creatorcomment =
    payload.creatorNotes || stExt.creator_notes || rawCard.creatorcomment || definitions;
  rawCard.tags = Array.isArray(payload.tags) ? payload.tags : rawCard.tags || [];

  rawCard.data = isPlainObject(rawCard.data) ? rawCard.data : {};
  rawCard.data.name = payload.name || rawCard.data.name || rawCard.name;
  rawCard.data.description = payload.description || rawCard.data.description || "";
  rawCard.data.personality = stExt.personality || rawCard.data.personality || "";
  rawCard.data.scenario = stExt.scenario || rawCard.data.scenario || "";
  rawCard.data.first_mes = stExt.first_mes || openings.first_mes || rawCard.data.first_mes || "";
  rawCard.data.mes_example = stExt.mes_example || rawCard.data.mes_example || "";
  rawCard.data.creator_notes =
    payload.creatorNotes || stExt.creator_notes || rawCard.data.creator_notes || definitions;
  rawCard.data.system_prompt = payload.systemPrompt || rawCard.data.system_prompt || "";
  rawCard.data.post_history_instructions =
    stExt.post_history_instructions || rawCard.data.post_history_instructions || "";
  rawCard.data.tags = Array.isArray(payload.tags) ? payload.tags : rawCard.data.tags || [];
  rawCard.data.creator = payload.creator || rawCard.data.creator || "";
  rawCard.data.character_version = rawCard.data.character_version || "";
  rawCard.data.alternate_greetings = Array.isArray(stExt.alternate_greetings)
    ? stExt.alternate_greetings
    : openings.alternate_greetings.length > 0
      ? openings.alternate_greetings
      : rawCard.data.alternate_greetings || [];
  rawCard.data.character_book = payload.characterBook || rawCard.data.character_book || null;
  rawCard.data.extensions = isPlainObject(rawCard.data.extensions) ? rawCard.data.extensions : {};

  if (stExt.talkativeness !== undefined && stExt.talkativeness !== null) {
    rawCard.data.extensions.talkativeness = stExt.talkativeness;
  }

  if (typeof stExt.world === "string" && stExt.world) {
    rawCard.data.extensions.world = stExt.world;
  }

  if (isPlainObject(stExt.depth_prompt)) {
    rawCard.data.extensions.depth_prompt = stExt.depth_prompt;
  }

  return rawCard;
}

async function avatarPayloadToFile(avatar, fallbackName) {
  if (!avatar) {
    return null;
  }

  let dataUri = null;

  if (typeof avatar === "string") {
    if (avatar.startsWith("data:")) {
      dataUri = avatar;
    } else if (/^https?:\/\//i.test(avatar)) {
      dataUri = await urlContentToDataUri(avatar);
    }
  } else if (isPlainObject(avatar)) {
    if (avatar.type === "inline_base64" && typeof avatar.data === "string") {
      const mimeType =
        typeof avatar.mimeType === "string" && avatar.mimeType ? avatar.mimeType : "image/png";
      const base64 = avatar.data.includes(",") ? avatar.data.split(",").pop() : avatar.data;
      dataUri = `data:${mimeType};base64,${base64}`;
    }

    if (avatar.type === "remote_url" && typeof avatar.url === "string") {
      dataUri = await urlContentToDataUri(avatar.url);
    }
  }

  if (!dataUri) {
    return null;
  }

  const response = await fetch(dataUri);
  const blob = await response.blob();
  return new File([blob], `${slugify(fallbackName)}.png`, {
    type: blob.type || "image/png",
  });
}

async function importUecCharacter(card) {
  const payload = isPlainObject(card?.payload) ? card.payload : {};
  const name = payload.name || "Imported Character";
  const rawCard = buildStRawCardFromUec(card);
  const formData = new FormData();

  formData.set("ch_name", name);
  formData.set("file_name", slugify(payload.id || name));
  formData.set("description", payload.description || "");
  formData.set("personality", rawCard.data?.personality || "");
  formData.set("scenario", rawCard.data?.scenario || "");
  formData.set("first_mes", rawCard.data?.first_mes || "");
  formData.set("mes_example", rawCard.data?.mes_example || "");
  formData.set("creator_notes", rawCard.data?.creator_notes || "");
  formData.set("system_prompt", rawCard.data?.system_prompt || "");
  formData.set("post_history_instructions", rawCard.data?.post_history_instructions || "");
  formData.set("tags", Array.isArray(payload.tags) ? payload.tags.join(", ") : "");
  formData.set("creator", rawCard.data?.creator || "");
  formData.set("character_version", rawCard.data?.character_version || "");
  formData.set("talkativeness", String(rawCard.data?.extensions?.talkativeness ?? 0.5));
  formData.set("fav", String(!!rawCard.data?.extensions?.fav));
  formData.set("world", rawCard.data?.extensions?.world || "");
  formData.set("depth_prompt_prompt", rawCard.data?.extensions?.depth_prompt?.prompt || "");
  formData.set("depth_prompt_depth", String(rawCard.data?.extensions?.depth_prompt?.depth ?? 4));
  formData.set("depth_prompt_role", rawCard.data?.extensions?.depth_prompt?.role || "system");
  formData.set("extensions", JSON.stringify(rawCard.data?.extensions || {}));
  formData.set("json_data", JSON.stringify(rawCard));

  for (const greeting of Array.isArray(rawCard.data?.alternate_greetings)
    ? rawCard.data.alternate_greetings
    : []) {
    formData.append("alternate_greetings", greeting);
  }

  try {
    const avatarFile = await avatarPayloadToFile(payload.avatar, name);
    if (avatarFile) {
      formData.set("avatar", avatarFile);
    }
  } catch (error) {
    console.warn(
      "SeedVault: failed to load avatar from UEC, falling back to default avatar.",
      error,
    );
    toastr.warning(t`Avatar import failed, using the default avatar instead.`, t`SeedVault`);
  }

  const response = await fetch("/api/characters/create", {
    method: "POST",
    headers: getRequestHeaders({ omitContentType: true }),
    body: formData,
    cache: "no-cache",
  });

  if (!response.ok) {
    throw new Error(`Character import failed with ${response.status}`);
  }

  const avatarId = await response.text();
  const context = getContext();
  await context.getCharacters();
  const importedCharacterId = context.characters.findIndex(
    (character) => character?.avatar === avatarId,
  );

  if (importedCharacterId >= 0) {
    await context.selectCharacterById(importedCharacterId);
    await applyImportedChatBackground(payload.chatBackground);
  }

  await refreshCharacterState();
  toastr.success(t`Character imported from UEC.`, t`SeedVault`);
}

async function applyImportedChatBackground(chatBackground) {
  const file = await avatarPayloadToFile(chatBackground, "chat-background");
  if (!file) {
    return;
  }

  const context = getContext();
  if (!context.getCurrentChatId?.()) {
    return;
  }

  const imageDataUri = await getBase64Async(file);
  const base64Data = imageDataUri.split(",")[1];
  const extension = getFileExtension(file);
  const subFolder = context.characters?.[context.characterId]?.name || "SeedVault";
  const imagePath = await saveBase64AsFile(
    base64Data,
    subFolder,
    `seedvault_bg_${Date.now()}`,
    extension,
  );
  const cssUrl = `url("${encodeURI(imagePath)}")`;

  const list = Array.isArray(context.chatMetadata?.[LIST_METADATA_KEY])
    ? context.chatMetadata[LIST_METADATA_KEY]
    : [];

  if (!list.includes(imagePath)) {
    list.push(imagePath);
  }

  context.chatMetadata[LIST_METADATA_KEY] = list;
  context.chatMetadata[BG_METADATA_KEY] = cssUrl;
  await context.saveMetadata();
}

function buildWorldInfoFromUsc(card) {
  const payload = isPlainObject(card?.payload) ? card.payload : {};
  const stExt = getExtensionNamespace(card, "com.sillytavern.worldinfo");

  if (isPlainObject(stExt.originalData) && isPlainObject(stExt.originalData.entries)) {
    return stExt.originalData;
  }

  const entryExtras = isPlainObject(stExt.entryExtras) ? stExt.entryExtras : {};
  const output = { entries: {} };
  const entries = Array.isArray(payload.entries) ? payload.entries : [];

  entries.forEach((entry, index) => {
    const entryId = String(entry.id ?? index);
    const extra = isPlainObject(entryExtras[entryId]) ? entryExtras[entryId] : {};

    output.entries[String(index)] = {
      uid: Number.isFinite(Number(entry.id)) ? Number(entry.id) : index,
      key: Array.isArray(entry.keywords) ? entry.keywords : [],
      keysecondary: Array.isArray(extra.keysecondary) ? extra.keysecondary : [],
      comment: entry.title || `Entry ${index + 1}`,
      content: entry.content || "",
      constant: !!entry.alwaysActive,
      selective: Array.isArray(entry.keywords) && entry.keywords.length > 0,
      order: Number(entry.priority ?? 100),
      position: Number(extra.position ?? 0),
      disable: entry.enabled === false,
      displayIndex: Number(entry.displayOrder ?? index),
      addMemo: extra.addMemo ?? true,
      group: extra.group ?? "",
      groupOverride: extra.groupOverride ?? false,
      groupWeight: extra.groupWeight ?? 100,
      sticky: extra.sticky ?? 0,
      cooldown: extra.cooldown ?? 0,
      delay: extra.delay ?? 0,
      probability: extra.probability ?? 100,
      depth: extra.depth ?? 4,
      useProbability: extra.useProbability ?? false,
      role: extra.role ?? null,
      vectorized: extra.vectorized ?? false,
      excludeRecursion: extra.excludeRecursion ?? false,
      preventRecursion: extra.preventRecursion ?? false,
      delayUntilRecursion: extra.delayUntilRecursion ?? false,
      scanDepth: extra.scanDepth ?? null,
      caseSensitive: entry.caseSensitive ?? extra.caseSensitive ?? null,
      matchWholeWords: extra.matchWholeWords ?? null,
      useGroupScoring: extra.useGroupScoring ?? null,
      automationId: extra.automationId ?? "",
    };
  });

  return output;
}

async function importUscLorebook(card) {
  const payload = isPlainObject(card?.payload) ? card.payload : {};
  const name = payload.name || payload.id || `imported-lorebook-${Date.now()}`;
  const data = buildWorldInfoFromUsc(card);

  const response = await fetch("/api/worldinfo/edit", {
    method: "POST",
    headers: getRequestHeaders(),
    body: JSON.stringify({ name, data }),
  });

  if (!response.ok) {
    throw new Error(`Lorebook import failed with ${response.status}`);
  }

  await refreshLorebookOptions(name);
  updateWorldInfoList();
  toastr.success(t`Lorebook imported from USC.`, t`SeedVault`);
}

async function importUscSystemPrompt(card) {
  const payload = isPlainObject(card?.payload) ? card.payload : {};
  const stExt = getExtensionNamespace(card, "com.sillytavern.sysprompt");
  const rawPreset = isPlainObject(stExt.rawPreset) ? structuredClone(stExt.rawPreset) : {};
  const name = payload.name || payload.id || `Imported Prompt ${Date.now()}`;
  const preset = {
    ...rawPreset,
    name,
    content: payload.content || rawPreset.content || "",
    post_history: stExt.post_history || rawPreset.post_history || "",
  };

  await getPresetManager("sysprompt").savePreset(name, preset);
  await refreshSystemPromptOptions(name);
  toastr.success(t`System prompt imported from USC.`, t`SeedVault`);
}

async function handleImportedCard(card) {
  if (!isPlainObject(card?.schema) || typeof card.schema.name !== "string") {
    throw new Error("Missing schema information");
  }

  if (card.schema.name === "UEC") {
    if (card.kind !== "character") {
      throw new Error("Only UEC character cards are supported right now");
    }

    await importUecCharacter(card);
    return;
  }

  if (card.schema.name === "USC") {
    if (card.kind === "lorebook") {
      await importUscLorebook(card);
      return;
    }

    if (card.kind === "system_prompt_template") {
      await importUscSystemPrompt(card);
      return;
    }

    throw new Error(`USC kind "${card.kind}" is not supported yet`);
  }

  throw new Error(`Unsupported schema "${card.schema.name}"`);
}

async function importSelectedFile(file) {
  const text = await file.text();
  const parsed = JSON.parse(text);
  await handleImportedCard(parsed);
}

async function exportCurrentCharacter() {
  const character = await fetchCurrentCharacter();
  const avatarDataUri = character.avatar
    ? await fetchCharacterAvatarDataUri(character.avatar)
    : null;
  const chatBackgroundDataUri = await fetchCurrentChatBackgroundDataUri();
  const card = buildUecCharacterCard(character, avatarDataUri, chatBackgroundDataUri);
  download(JSON.stringify(card, null, 2), `${slugify(card.payload.name)}.uec`, "application/json");
}

async function exportCurrentCharacterFromMenu(event) {
  event.preventDefault();
  event.stopPropagation();

  $("#export_format_popup").hide();

  await createOrEditCharacter();
  await exportCurrentCharacter();
}

async function exportSelectedLorebook() {
  const name = String($("#seedvault_lorebook_select").val() || "");
  if (!name) {
    throw new Error("Select a lorebook first");
  }

  const worldInfo = await fetchLorebook(name);
  const card = buildUscLorebookCard(name, worldInfo);
  download(JSON.stringify(card, null, 2), `${slugify(name)}.usc`, "application/json");
}

async function exportSelectedSystemPrompt() {
  const name = String($("#seedvault_sysprompt_select").val() || "");
  if (!name) {
    throw new Error("Select a system prompt first");
  }

  const prompt = system_prompts.find((item) => item.name === name);
  if (!prompt) {
    throw new Error("Selected system prompt was not found");
  }

  const card = buildUscSystemPromptCard(prompt);
  download(JSON.stringify(card, null, 2), `${slugify(name)}.usc`, "application/json");
}

async function refreshCharacterState() {
  const stub = getCurrentCharacterStub();
  $("#seedvault_current_character").text(stub?.name || t`No active character`);
}

async function refreshLorebookOptions(selectedName) {
  const settings = getSettings();
  const items = await fetchLorebookList();
  const select = $("#seedvault_lorebook_select");
  select.empty();

  select.append(new Option(t`Select a lorebook`, ""));
  for (const item of items) {
    const value = item.file_id || item.name;
    select.append(new Option(item.name || value, value));
  }

  const desired = selectedName || settings.lastLorebook;
  if (desired && select.find(`option[value="${CSS.escape(desired)}"]`).length > 0) {
    select.val(desired);
  } else if (items[0]) {
    select.val(items[0].file_id || items[0].name);
  }

  settings.lastLorebook = String(select.val() || "");
}

async function refreshSystemPromptOptions(selectedName) {
  const settings = getSettings();
  const select = $("#seedvault_sysprompt_select");
  select.empty();

  select.append(new Option(t`Select a system prompt`, ""));
  for (const prompt of system_prompts) {
    select.append(new Option(prompt.name, prompt.name));
  }

  const desired = selectedName || settings.lastSystemPrompt;
  if (desired && system_prompts.some((prompt) => prompt.name === desired)) {
    select.val(desired);
  } else if (system_prompts[0]) {
    select.val(system_prompts[0].name);
  }

  settings.lastSystemPrompt = String(select.val() || "");
}

function bindButton(selector, callback) {
  $(document).on("click", selector, async function () {
    try {
      await callback();
    } catch (error) {
      console.error("SeedVault:", error);
      toastr.error(String(error?.message || error), t`SeedVault`);
    }
  });
}

function createSettingsHtml() {
  return `
        <div id="seedvault_settings" class="seedvault-settings">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>SeedVault</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <div class="seedvault-copy">Export SillyTavern assets as LettuceAI <code>.uec</code> and <code>.usc</code> cards, then import them back later.</div>

                    <div class="seedvault-section">
                        <div class="seedvault-title">UEC Character</div>
                        <div class="seedvault-row">
                            <div id="seedvault_current_character" class="seedvault-current">No active character</div>
                            <div id="seedvault_export_character" class="menu_button">${t`Export Current Character`}</div>
                        </div>
                    </div>

                    <div class="seedvault-section">
                        <div class="seedvault-title">USC Lorebook</div>
                        <div class="seedvault-row">
                            <select id="seedvault_lorebook_select" class="text_pole seedvault-select"></select>
                            <div id="seedvault_refresh_lorebooks" class="menu_button">${t`Refresh`}</div>
                            <div id="seedvault_export_lorebook" class="menu_button">${t`Export Lorebook`}</div>
                        </div>
                    </div>

                    <div class="seedvault-section">
                        <div class="seedvault-title">USC System Prompt</div>
                        <div class="seedvault-row">
                            <select id="seedvault_sysprompt_select" class="text_pole seedvault-select"></select>
                            <div id="seedvault_refresh_sysprompts" class="menu_button">${t`Refresh`}</div>
                            <div id="seedvault_export_sysprompt" class="menu_button">${t`Export System Prompt`}</div>
                        </div>
                    </div>

                    <div class="seedvault-section">
                        <div class="seedvault-title">Import</div>
                        <div class="seedvault-row">
                            <input id="seedvault_import_name" class="text_pole seedvault-input" value="" readonly placeholder="${t`Choose a .uec or .usc file`}" />
                            <div id="seedvault_import_button" class="menu_button">${t`Import UEC/USC`}</div>
                        </div>
                    </div>

                    <div class="seedvault-note">Supported now: UEC <code>character</code>, USC <code>lorebook</code>, and USC <code>system_prompt_template</code>.</div>
                    <input id="seedvault_import_file" type="file" hidden />
                </div>
            </div>
        </div>
    `;
}

function ensureCharacterExportMenuItem() {
  const popup = $("#export_format_popup");
  if (!popup.length || popup.find('[data-format="uec"]').length > 0) {
    return;
  }

  const item = $('<div class="export_format list-group-item" data-format="uec">UEC</div>');
  item.on("click", async function (event) {
    try {
      await exportCurrentCharacterFromMenu(event);
    } catch (error) {
      console.error("SeedVault:", error);
      toastr.error(String(error?.message || error), t`SeedVault`);
    }
  });

  popup.append(item);
}

jQuery(async () => {
  ensureSettings();
  ensureCharacterExportMenuItem();

  if (!document.getElementById("seedvault_settings")) {
    $("#extensions_settings2").append(createSettingsHtml());
  }

  await refreshCharacterState();
  await refreshLorebookOptions();
  await refreshSystemPromptOptions();

  bindButton("#seedvault_export_character", exportCurrentCharacter);
  bindButton("#seedvault_refresh_lorebooks", () => refreshLorebookOptions());
  bindButton("#seedvault_export_lorebook", exportSelectedLorebook);
  bindButton("#seedvault_refresh_sysprompts", () => refreshSystemPromptOptions());
  bindButton("#seedvault_export_sysprompt", exportSelectedSystemPrompt);

  $("#seedvault_lorebook_select").on("change", function () {
    getSettings().lastLorebook = String($(this).val() || "");
  });

  $("#seedvault_sysprompt_select").on("change", function () {
    getSettings().lastSystemPrompt = String($(this).val() || "");
  });

  $("#seedvault_import_button").on("click", () => $("#seedvault_import_file").trigger("click"));
  $("#seedvault_import_file").on("change", async function (event) {
    const file = event.target instanceof HTMLInputElement ? event.target.files?.[0] : null;
    if (!file) {
      return;
    }

    $("#seedvault_import_name").val(file.name);

    try {
      await importSelectedFile(file);
    } catch (error) {
      console.error("SeedVault:", error);
      toastr.error(String(error?.message || error), t`SeedVault`);
    } finally {
      $(this).val("");
    }
  });
});
