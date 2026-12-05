import {getSystemConfigDirectory} from "./ConfigHelper";
import fs from "fs";
import path from "path";
import * as yaml from "js-yaml";
import getWebsocketServer from "../App";
import {logNotice, logRegular, logWarn} from "./LogHelper";
import {getTemplateVariables} from "./TemplateHelper";
import {getCachedVariables} from "./VariableHelper";
import {redis} from "../clients/redis/Redis";
import {updateConfiguredEventIndex} from "./EventHelper";
import BaseMacroTask from "../abstracts/BaseMacroTask";
import OBSMacroTask from "./MacroTasks/OBSMacroTask";
import ApiRequestMacroTask from "./MacroTasks/ApiRequestMacroTask";
import WebsocketMacroTask from "./MacroTasks/WebsocketMacroTask";
import FunctionMacroTask from "./MacroTasks/FunctionMacroTask";
import VariableMacroTask from "./MacroTasks/VariableMacroTask";
import FileMacroTask from "./MacroTasks/FileMacroTask";
import MediaMacroTask from "./MacroTasks/MediaMacroTask";
import WledMacroTask from "./MacroTasks/WledMacroTask";
import MusicMacroTask from "./MacroTasks/MusicMacroTask";
import MacroMacroTask from "./MacroTasks/MacroMacroTask";
import WebhookMacroTask from "./MacroTasks/WebhookMacroTask";
import YoloboxMacroTask from "./MacroTasks/YoloboxMacroTask";
import NeopixelMacroTask from "./MacroTasks/NeopixelMacroTask";
import AlertMacroTask from "./MacroTasks/AlertMacroTask";
import DummyAlertMacroTask from "./MacroTasks/DummyAlertMacroTask";
import ChannelPointMacroTask from "./MacroTasks/ChannelPointMacroTask";
import TimerMacroTask from "./MacroTasks/TimerMacroTask";
import CurrencyMacroTask from "./MacroTasks/CurrencyMacroTask";
import EffectMacroTask from "./MacroTasks/EffectMacroTask";
import AnimationMacroTask from "./MacroTasks/AnimationMacroTask";
import CssMacroTask from "./MacroTasks/CssMacroTask";
import FormatMacroTask from "./MacroTasks/FormatMacroTask";
import {attachTwitchUserVariables} from "./TwitchUserVariableHelper";
import OverlayVariableMacroTask from "./MacroTasks/OverlayVariableMacroTask";
import KeyboardMacroTask from "./MacroTasks/KeyboardMacroTask";
import RotateSceneMacroTask from "./MacroTasks/RotateSceneMacroTask";
import AutoMacroTask from "./MacroTasks/AutoMacroTask";
import TwitchMacroTask from "./MacroTasks/TwitchMacroTask";
import AudioMacroTask from "./MacroTasks/AudioMacroTask";
import SystemMacroTask from "./MacroTasks/SystemMacroTask";
import ThemeTask from "./MacroTasks/ThemeTask";
import OllamaMacroTask from "./MacroTasks/OllamaMacroTask";
import CommandMacroTask from "./MacroTasks/CommandMacroTask";
import ColorConverterMacroTask from "./MacroTasks/ColorConverterMacroTask";

let macros: any = {};

const MACRO_FILE_EXTENSIONS = [".yaml", ".yml", ".json"];


function atomicWriteConfigFileSync(filePath: string, content: string) {
    const directory = path.dirname(filePath);
    fs.mkdirSync(directory, {recursive: true});

    const tempPath = path.join(
        directory,
        `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );

    let fd: number | undefined;

    try {
        const mode = fs.existsSync(filePath)
            ? fs.statSync(filePath).mode & 0o777
            : 0o666;

        fd = fs.openSync(tempPath, "wx", mode);
        fs.writeFileSync(fd, content, "utf8");
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;

        fs.renameSync(tempPath, filePath);

        const directoryFd = fs.openSync(directory, "r");
        try {
            fs.fsyncSync(directoryFd);
        } finally {
            fs.closeSync(directoryFd);
        }
    } catch (error) {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            } catch {
                // Ignore cleanup errors and keep the original write error.
            }
        }

        try {
            if (fs.existsSync(tempPath)) {
                fs.unlinkSync(tempPath);
            }
        } catch {
            // Ignore cleanup errors and keep the original write error.
        }

        throw error;
    }
}

const macroRawMemoryCache = new Map<string, string>();

let macroTasks: Record<string, BaseMacroTask> = {}

function getMacroCacheKey(name: string) {
    return `macro_${name}`;
}

function logMacroCacheError(action: string, cacheKey: string, error: any) {
    const errorName = error?.name ?? "";
    const errorMessage = error?.message ?? String(error ?? "unknown error");

    if (errorName === "AbortError" || /abort|timeout|timed out/i.test(errorMessage)) {
        logWarn(`macro cache ${action} skipped ${cacheKey}: redis timeout/abort`);
        return;
    }

    logWarn(`failed to ${action} macro cache ${cacheKey}`);
    logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
}

function getMacroCacheNameFromContent(filePath: string, content: string) {
    try {
        const extension = path.extname(filePath).toLowerCase();
        const macroConfig = extension === ".json"
            ? JSON.parse(content)
            : yaml.load(content) ?? {};

        return (macroConfig as any)?.name ?? getMacroNameFromFile(filePath);
    } catch (error) {
        return getMacroNameFromFile(filePath);
    }
}

function updateMacroRawCache(name: string, content: string, persist: boolean = true) {
    if (!name) return;

    const cacheKey = getMacroCacheKey(name);
    macroRawMemoryCache.set(cacheKey, content);

    if (!persist) return;

    Promise.resolve(redis.setVariable(cacheKey, content)).catch((error: any) => {
        logMacroCacheError("update", cacheKey, error);
    });
}

function deleteMacroRawCache(name: string) {
    if (!name) return;

    const cacheKey = getMacroCacheKey(name);
    macroRawMemoryCache.delete(cacheKey);

    Promise.resolve(redis.deleteVariable(cacheKey)).catch((error: any) => {
        logMacroCacheError("delete", cacheKey, error);
    });
}

function warmMacroRawCacheFromRedis(name: string) {
    if (!name) return;

    const cacheKey = getMacroCacheKey(name);

    Promise.resolve(redis.getVariable(cacheKey)).then((content: string | null | undefined) => {
        if (typeof content === "string") {
            macroRawMemoryCache.set(cacheKey, content);
        }
    }).catch((error: any) => {
        logMacroCacheError("read", cacheKey, error);
    });
}

function readMacroRawContent(filePath: string, persist: boolean = false) {
    const content = fs.readFileSync(filePath, "utf8");
    updateMacroRawCache(getMacroCacheNameFromContent(filePath, content), content, persist);
    return content;
}

async function readMacroRawContentCached(filePath: string) {
    const fileNameMacroName = getMacroNameFromFile(filePath);
    const fileNameCacheKey = getMacroCacheKey(fileNameMacroName);
    const memoryCachedFileContent = macroRawMemoryCache.get(fileNameCacheKey);

    if (memoryCachedFileContent !== undefined) {
        return memoryCachedFileContent;
    }

    try {
        const redisCachedFileContent = await redis.getVariable(fileNameCacheKey);

        if (typeof redisCachedFileContent === "string") {
            macroRawMemoryCache.set(fileNameCacheKey, redisCachedFileContent);
            return redisCachedFileContent;
        }
    } catch (error: any) {
        logMacroCacheError("read", fileNameCacheKey, error);
    }

    const content = fs.readFileSync(filePath, "utf8");
    const macroName = getMacroCacheNameFromContent(filePath, content);
    const macroCacheKey = getMacroCacheKey(macroName);

    if (macroCacheKey !== fileNameCacheKey) {
        const memoryCachedMacroContent = macroRawMemoryCache.get(macroCacheKey);

        if (memoryCachedMacroContent !== undefined) {
            return memoryCachedMacroContent;
        }

        try {
            const redisCachedMacroContent = await redis.getVariable(macroCacheKey);

            if (typeof redisCachedMacroContent === "string") {
                macroRawMemoryCache.set(macroCacheKey, redisCachedMacroContent);
                return redisCachedMacroContent;
            }
        } catch (error: any) {
            logMacroCacheError("read", macroCacheKey, error);
        }
    }

    updateMacroRawCache(macroName, content, false);

    return content;
}

type MacroFileEntry = {
    name: string;
    path: string;
    type: "file" | "directory";
    extension?: string;
};

export function getMacroDirectory() {
    return path.join(getSystemConfigDirectory(), "macros");
}

function ensureMacroDirectory() {
    fs.mkdirSync(getMacroDirectory(), {recursive: true});
}

function normalizeMacroPath(inputPath: string = "") {
    const normalized = path.normalize(inputPath).replace(/^([/\\])+/, "");

    if (normalized === ".") return "";

    if (normalized.split(path.sep).includes("..")) {
        throw new Error("invalid macro path");
    }

    return normalized;
}

function resolveMacroPath(inputPath: string = "") {
    ensureMacroDirectory();

    const macroDirectory = getMacroDirectory();
    const resolvedPath = path.resolve(macroDirectory, normalizeMacroPath(inputPath));

    if (resolvedPath !== macroDirectory && !resolvedPath.startsWith(`${macroDirectory}${path.sep}`)) {
        throw new Error("invalid macro path");
    }

    return resolvedPath;
}

function isMacroFile(filePath: string) {
    return MACRO_FILE_EXTENSIONS.includes(path.extname(filePath).toLowerCase());
}

function getMacroNameFromFile(filePath: string) {
    return path.basename(filePath, path.extname(filePath));
}

function parseMacroConfigContent(filePath: string, content: string) {
    const extension = path.extname(filePath).toLowerCase();

    if (extension === ".json") {
        return JSON.parse(content);
    }

    return yaml.load(content) ?? {};
}

function readMacroConfigFile(filePath: string) {
    return parseMacroConfigContent(filePath, readMacroRawContent(filePath));
}

function walkMacroFiles(directory: string): string[] {
    if (!fs.existsSync(directory)) return [];

    const result: string[] = [];

    for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
        const entryPath = path.join(directory, entry.name);

        if (entry.isDirectory()) {
            result.push(...walkMacroFiles(entryPath));
            continue;
        }

        if (entry.isFile() && isMacroFile(entryPath)) {
            result.push(entryPath);
        }
    }

    return result;
}


function sanitizeMacroFileName(name: string) {
    return String(name)
            .trim()
            .replace(/[\\/]+/g, "_")
            .replace(/[^a-zA-Z0-9_.-]+/g, "_")
            .replace(/^\.+/, "")
        || "macro";
}

// While set, name lookups resolve from a single directory walk instead of
// re-walking and re-parsing every macro file per lookup. Only active inside
// withMacroFileIndex(), so file changes outside that scope are always seen.
let macroFileIndex: Map<string, string> | null = null;

function buildMacroFileIndex() {
    const index = new Map<string, string>();

    for (const filePath of walkMacroFiles(getMacroDirectory())) {
        const fileName = getMacroNameFromFile(filePath);

        try {
            const macroConfig = readMacroConfigFile(filePath) as any;
            const macroName = macroConfig?.name ?? fileName;
            if (!index.has(macroName)) index.set(macroName, filePath);
        } catch (error) {
            logWarn(`failed to inspect macro file ${filePath}`);
            logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
        }

        if (!index.has(fileName)) index.set(fileName, filePath);
    }

    return index;
}

export function withMacroFileIndex<T>(fn: () => T): T {
    if (macroFileIndex) return fn();

    ensureMacroDirectory();
    macroFileIndex = buildMacroFileIndex();

    try {
        return fn();
    } finally {
        macroFileIndex = null;
    }
}

function findMacroFileByName(name: string): string | undefined {
    if (macroFileIndex) {
        return macroFileIndex.get(name);
    }

    ensureMacroDirectory();

    for (const filePath of walkMacroFiles(getMacroDirectory())) {
        try {
            const macroConfig = readMacroConfigFile(filePath) as any;
            const macroName = macroConfig?.name ?? getMacroNameFromFile(filePath);

            if (macroName === name || getMacroNameFromFile(filePath) === name) {
                return filePath;
            }
        } catch (error) {
            logWarn(`failed to inspect macro file ${filePath}`);
            logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
        }
    }

    return undefined;
}

function resolveExistingMacroFile(inputPathOrName: string = "") {
    if (!inputPathOrName) {
        throw new Error("macro path or name is required");
    }

    const normalized = normalizeMacroPath(inputPathOrName);
    const directPath = resolveMacroPath(normalized);

    if (fs.existsSync(directPath)) {
        return directPath;
    }

    if (!path.extname(normalized)) {
        const yamlPath = resolveMacroPath(`${normalized}.yaml`);
        if (fs.existsSync(yamlPath)) return yamlPath;

        const ymlPath = resolveMacroPath(`${normalized}.yml`);
        if (fs.existsSync(ymlPath)) return ymlPath;

        const jsonPath = resolveMacroPath(`${normalized}.json`);
        if (fs.existsSync(jsonPath)) return jsonPath;

        const namedFilePath = findMacroFileByName(normalized);
        if (namedFilePath) return namedFilePath;
    }

    throw new Error("macro file not found");
}

function resolveEditableMacroFile(inputPathOrName: string = "") {
    if (!inputPathOrName) {
        throw new Error("macro path or name is required");
    }

    try {
        return resolveExistingMacroFile(inputPathOrName);
    } catch (error) {
        const normalized = normalizeMacroPath(inputPathOrName);

        if (!path.extname(normalized)) {
            return resolveMacroPath(`${sanitizeMacroFileName(normalized)}.yaml`);
        }

        return resolveMacroPath(normalized);
    }
}

function relativeMacroPath(filePath: string) {
    return path.relative(getMacroDirectory(), filePath).replace(/\\/g, "/");
}

function normalizeMacroConfig(macroConfig: any, macroName: string, filePath: string) {
    return {
        ...macroConfig,
        name: macroName,
        description: String(macroConfig?.description ?? ""),
        hide_from_cloud:
            macroConfig?.hide_from_cloud === true
            || macroConfig?.hideFromCloud === true,
        tasks: macroConfig?.tasks ?? [],
        file: relativeMacroPath(filePath),
    };
}

/**
 * Cloud-safe macro projection.
 *
 * Macros with hide_from_cloud=true never leave the local backend. The
 * remaining entries keep their normal macro data, including description, so
 * the cloud UI can display useful labels/details without maintaining a second
 * metadata store.
 */
export function getCloudMacros() {
    const result: Record<string, any> = {};

    for (const [name, macro] of Object.entries(macros)) {
        if (
            (macro as any)?.hide_from_cloud === true
            || (macro as any)?.hideFromCloud === true
        ) {
            continue;
        }

        result[name] = {
            ...(macro as any),
            description: String((macro as any)?.description ?? ""),
            hide_from_cloud: false,
        };

        // Never leak a legacy alias if a config happened to contain it.
        delete result[name].hideFromCloud;
    }

    return result;
}

function loadMacrosFromFiles() {
    ensureMacroDirectory();

    for (const filePath of walkMacroFiles(getMacroDirectory())) {
        try {
            const macroConfig = readMacroConfigFile(filePath) as any;
            const macroName = macroConfig?.name ?? getMacroNameFromFile(filePath);

            if (!macroName) continue;

            macros[macroName] = normalizeMacroConfig(
                macroConfig,
                macroName,
                filePath,
            );
        } catch (error) {
            logWarn(`failed to load macro file ${filePath}`);
            logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
        }
    }
}

export function listMacroFiles(inputPath: string = ""): MacroFileEntry[] {
    const directory = resolveMacroPath(inputPath);

    if (!fs.existsSync(directory)) {
        return [];
    }

    if (!fs.statSync(directory).isDirectory()) {
        throw new Error("macro path is not a directory");
    }

    // @ts-ignore
    return fs.readdirSync(directory, {withFileTypes: true})
        .filter(entry => entry.isDirectory() || (entry.isFile() && isMacroFile(entry.name)))
        .map(entry => ({
            name: entry.name,
            path: path.join(normalizeMacroPath(inputPath), entry.name).replace(/\\/g, "/"),
            type: entry.isDirectory() ? "directory" : "file",
            extension: entry.isFile() ? path.extname(entry.name).replace(/^\./, "") : undefined,
        }))
        .sort((a, b) => {
            if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
            return a.name.localeCompare(b.name);
        });
}

export async function readMacroFile(inputPathOrName: string) {
    const filePath = resolveExistingMacroFile(inputPathOrName);

    if (!fs.statSync(filePath).isFile()) {
        throw new Error("macro file not found");
    }

    if (!isMacroFile(filePath)) {
        throw new Error("unsupported macro file type");
    }

    return {
        path: relativeMacroPath(filePath),
        content: await readMacroRawContentCached(filePath),
    };
}

export function editMacroFile(inputPathOrName: string, content: string) {
    const filePath = resolveEditableMacroFile(inputPathOrName);

    if (!isMacroFile(filePath)) {
        throw new Error("macro file must be .yaml, .yml or .json");
    }

    const previousContent = fs.existsSync(filePath) && fs.statSync(filePath).isFile()
        ? fs.readFileSync(filePath, "utf8")
        : undefined;
    const nextContent = String(content ?? "");

    if (!nextContent.trim()) {
        throw new Error("refusing to write empty macro");
    }

    parseMacroConfigContent(filePath, nextContent);

    atomicWriteConfigFileSync(filePath, nextContent);

    const macroName = getMacroCacheNameFromContent(filePath, nextContent);
    updateMacroRawCache(macroName, nextContent);

    loadMacros();
    updateConfiguredEventIndex();

    return {
        path: relativeMacroPath(filePath),
    };
}

export function deleteMacroFile(inputPathOrName: string) {
    const filePath = resolveExistingMacroFile(inputPathOrName);
    const deletedMacroNames = fs.statSync(filePath).isDirectory()
        ? walkMacroFiles(filePath).map(file => {
            try {
                return (readMacroConfigFile(file) as any)?.name ?? getMacroNameFromFile(file);
            } catch (error) {
                return getMacroNameFromFile(file);
            }
        })
        : (() => {
            try {
                return [(readMacroConfigFile(filePath) as any)?.name ?? getMacroNameFromFile(filePath)];
            } catch (error) {
                return [getMacroNameFromFile(filePath)];
            }
        })();

    if (fs.statSync(filePath).isDirectory()) {
        fs.rmSync(filePath, {recursive: true, force: true});
    } else {
        fs.unlinkSync(filePath);
    }

    for (const macroName of deletedMacroNames) {
        deleteMacroRawCache(macroName);
    }

    loadMacros();

    return {
        path: relativeMacroPath(filePath),
    };
}

export function moveMacroFile(source: string, target: string) {
    const sourcePath = resolveMacroPath(source);
    const targetPath = resolveMacroPath(target);

    if (!fs.existsSync(sourcePath)) {
        throw new Error("source macro path not found");
    }

    if (fs.existsSync(targetPath)) {
        throw new Error("target macro path already exists");
    }

    fs.mkdirSync(path.dirname(targetPath), {recursive: true});
    fs.renameSync(sourcePath, targetPath);

    if (fs.statSync(targetPath).isFile() && isMacroFile(targetPath)) {
        const content = fs.readFileSync(targetPath, "utf8");
        updateMacroRawCache(getMacroCacheNameFromContent(targetPath, content), content);
    }

    loadMacros();

    return {
        source: normalizeMacroPath(source).replace(/\\/g, "/"),
        target: normalizeMacroPath(target).replace(/\\/g, "/"),
    };
}



type MacroUploadFile = {
    originalname?: string;
    buffer?: Buffer;
};

function sanitizeMacroUploadFileName(name: string) {
    const extension = path.extname(name).toLowerCase();
    const baseName = path.basename(name, extension);

    return `${sanitizeMacroFileName(baseName)}${extension || ".yaml"}`;
}

export async function addMacroFilesFromUpload(files: MacroUploadFile[] = [], targetPath: string = "") {
    ensureMacroDirectory();

    const targetDirectory = resolveMacroPath(targetPath);
    fs.mkdirSync(targetDirectory, {recursive: true});

    const added: MacroFileEntry[] = [];

    for (const file of files) {
        if (!file?.buffer) continue;

        const originalName = file.originalname ?? "macro.yaml";
        const fileName = sanitizeMacroUploadFileName(originalName);
        const extension = path.extname(fileName).toLowerCase();

        if (!MACRO_FILE_EXTENSIONS.includes(extension)) {
            throw new Error(`unsupported macro file type: ${originalName}`);
        }

        const filePath = path.join(targetDirectory, fileName);
        const resolvedFilePath = path.resolve(filePath);

        if (resolvedFilePath !== getMacroDirectory() && !resolvedFilePath.startsWith(`${getMacroDirectory()}${path.sep}`)) {
            throw new Error("invalid macro upload path");
        }

        const content = file.buffer.toString("utf8");

        if (!content.trim()) {
            throw new Error(`refusing to write empty macro: ${originalName}`);
        }

        // Validate before writing so broken yaml/json uploads do not poison the macro directory.
        parseMacroConfigContent(resolvedFilePath, content);

        atomicWriteConfigFileSync(resolvedFilePath, content);

        const macroName = getMacroCacheNameFromContent(resolvedFilePath, content);
        updateMacroRawCache(macroName, content);

        added.push({
            name: path.basename(resolvedFilePath),
            path: relativeMacroPath(resolvedFilePath),
            type: "file",
            extension: extension.replace(/^\./, ""),
        });
    }

    loadMacros();

    return added;
}

export function createMacroFolder(inputPath: string = "", name: string) {
    if (!name) {
        throw new Error("folder name is required");
    }

    const folderPath = resolveMacroPath(path.join(inputPath, name));
    fs.mkdirSync(folderPath, {recursive: true});

    return {
        path: path.join(normalizeMacroPath(inputPath), name).replace(/\\/g, "/"),
    };
}


const cancelledEvents = new Set<string>()

export function cancelMacroEvent(eventUuid: string | undefined) {
    if (!eventUuid) return
    cancelledEvents.add(eventUuid)
}

export function clearCancelledMacroEvent(eventUuid: string | undefined) {
    if (!eventUuid) return
    cancelledEvents.delete(eventUuid)
}

function isMacroEventCancelled(variables: any) {
    return variables?.eventUuid && cancelledEvents.has(variables.eventUuid)
}

export default function loadMacros() {
    logRegular("load macros");
    macros = {}
    macroTasks = {}

    registerMacroTasks(
        new OBSMacroTask(),
        new ApiRequestMacroTask(),
        new AudioMacroTask(),
        new WebsocketMacroTask(),
        new FunctionMacroTask(),
        new VariableMacroTask(),
        new FileMacroTask(),
        new MediaMacroTask(),
        new WledMacroTask(),
        new MusicMacroTask(),
        new MacroMacroTask({isMacroPresent, triggerMacro}),
        new WebhookMacroTask(),
        new YoloboxMacroTask(),
        new NeopixelMacroTask(),
        new AlertMacroTask(),
        new DummyAlertMacroTask(),
        new ChannelPointMacroTask(),
        new TimerMacroTask(),
        new EffectMacroTask(),
        new AnimationMacroTask(),
        new CssMacroTask(),
        new FormatMacroTask(),
        new OverlayVariableMacroTask(),
        new KeyboardMacroTask(),
        new RotateSceneMacroTask(),
        new AutoMacroTask(),
        new TwitchMacroTask(),
        new SystemMacroTask(),
        new ThemeTask(),
        new OllamaMacroTask(),
        new CommandMacroTask(),
        new ColorConverterMacroTask(),
        new CurrencyMacroTask()
    )

    loadMacrosFromFiles();

    getWebsocketServer().send("notify_macro_update", {macros});
}

export function getMacros() {
    return macros;
}

export function getMacroConfig(name: string) {
    if (!name) return undefined;

    if (macros[name] !== undefined) {
        return macros[name];
    }

    try {
        const filePath = findMacroFileByName(name);
        if (!filePath) return undefined;

        const macroConfig = readMacroConfigFile(filePath) as any;
        const macroName =
            macroConfig?.name
            ?? getMacroNameFromFile(filePath);

        return normalizeMacroConfig(
            macroConfig,
            macroName,
            filePath,
        );
    } catch (error) {
        logWarn(`failed to read macro config ${name}`);
        logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
        return undefined;
    }
}

export function isMacroPresent(name: string) {
    if (!name) return false;

    if (macros[name] !== undefined) {
        return true;
    }

    try {
        return findMacroFileByName(name) !== undefined;
    } catch (error) {
        logWarn(`failed to check if macro ${name} is present`);
        logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
        return false;
    }
}

export function hasMacroTasks(name: string) {
    if (!name) return false;

    const loadedMacro = macros[name];
    if (loadedMacro !== undefined && Array.isArray(loadedMacro?.tasks) && loadedMacro.tasks.length > 0) {
        return true;
    }

    try {
        const filePath = findMacroFileByName(name);
        if (!filePath) return false;

        const macroConfig = readMacroConfigFile(filePath) as any;
        const tasks = Array.isArray(macroConfig?.tasks) ? macroConfig.tasks : [];

        // A macro can already exist in memory with an empty/stale task list while
        // its file on disk has since been populated. Refresh that exact entry
        // before configured events decide there is nothing to execute.
        if (tasks.length > 0 && (!loadedMacro || !Array.isArray(loadedMacro?.tasks) || loadedMacro.tasks.length === 0)) {
            const macroName = macroConfig?.name ?? getMacroNameFromFile(filePath);
            macros[macroName] = normalizeMacroConfig(
                {
                    ...macroConfig,
                    tasks,
                },
                macroName,
                filePath,
            );

            // Keep exact event-name lookup working when the filename matched the
            // requested key but an explicit macro name differs.
            if (macroName !== name) {
                macros[name] = macros[macroName];
            }
        }

        return tasks.length > 0;
    } catch (error) {
        logWarn(`failed to check if macro ${name} has tasks`);
        logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
        return false;
    }
}

export function requireMacroPresent(name: string) {
    if (!isMacroPresent(name)) {
        throw new Error(`macro not found: ${name}`);
    }

    return true;
}

function registerMacroTasks(...tasks: BaseMacroTask[]) {
    for (const task of tasks) {
        macroTasks[task.getChannel()] = task;
    }
}

export function getNestedValue(obj: any, path: string): any {
    return path.split(".").reduce((acc, key) => acc?.[key], obj);
}

export function interpolateTemplate(input: string, variables: any): string {
    return input
        .replace(/"\$\{([^}]+)\}"/g, (_, variablePath) => {
            const value = getNestedValue(variables, variablePath.trim());

            if (value === undefined || value === null) {
                return JSON.stringify("");
            }

            return JSON.stringify(value);
        })
        .replace(/\$\{([^}]+)\}/g, (_, variablePath) => {
            const value = getNestedValue(variables, variablePath.trim());

            if (value === undefined || value === null) {
                return "";
            }

            const stringValue =
                typeof value === "object"
                    ? JSON.stringify(value)
                    : String(value);

            return JSON.stringify(stringValue).slice(1, -1);
        });
}


export function interpolateTemplateValue(input: any, variables: any): any {
    if (input === undefined || input === null) {
        return input;
    }

    if (Array.isArray(input)) {
        return input.map(value => interpolateTemplateValue(value, variables));
    }

    if (typeof input === "object") {
        return Object.fromEntries(
            Object.entries(input).map(([key, value]) => [
                key,
                interpolateTemplateValue(value, variables),
            ]),
        );
    }

    if (typeof input !== "string") {
        return input;
    }

    const exactVariable = input.match(/^\$\{([^}]+)}$/);

    if (exactVariable) {
        const value = getNestedValue(variables, exactVariable[1].trim());
        return value ?? "";
    }

    return input.replace(/\$\{([^}]+)}/g, (_, variablePath) => {
        const value = getNestedValue(variables, variablePath.trim());

        if (value === undefined || value === null) {
            return "";
        }

        return typeof value === "object"
            ? JSON.stringify(value)
            : String(value);
    });
}

function interpolateMacroTask(preTask: any, variables: any) {
    return interpolateTemplateValue(preTask, variables);
}

async function executeMacroTask(task: any, variables: any) {
    if (task.channel === "function" && task.method === "parallel") {
        const parallelTasks = Array.isArray(task.data?.tasks) ? task.data.tasks : [];

        logRegular(`trigger function: parallel (${parallelTasks.length} tasks)`);

        await Promise.all(parallelTasks.map(async (parallelTask: any) => {
            if (isMacroEventCancelled(variables)) {
                return;
            }

            const interpolatedTask = interpolateMacroTask(parallelTask, variables);
            await executeMacroTask(interpolatedTask, variables);
        }));

        return;
    }

    const macroTask = macroTasks[task.channel];

    if (!macroTask) {
        logWarn(`Task for the Channel ${task.channel} is invalid!`);
        return;
    }

    const taskData = task.data ?? task;

    if (task.endpoint !== undefined && taskData && typeof taskData === "object") {
        taskData.endpoint = task.endpoint;
    }

    await macroTask.run(task.channel, task.method, taskData, variables);
}

// `${var}` keeps the variable's type (e.g. number from function.random) while
// case inputs from YAML/editor are usually strings, so compare primitives by
// their string form.
function switchValuesMatch(input: any, caseInput: any): boolean {
    if (input === caseInput) return true;

    const isPrimitive = (value: any) =>
        typeof value === "string" || typeof value === "number" || typeof value === "boolean";

    if (isPrimitive(input) && isPrimitive(caseInput)) {
        return String(input).trim() === String(caseInput).trim();
    }

    return false;
}

// Collects the case candidates of a random switch starting at `switchIndex`.
// Consecutive case markers without a body between them share one body
// (multiple inputs / fall-through) and therefore count as one candidate.
// Returns a map of task index -> candidate ordinal plus the candidate weights.
function collectRandomSwitchCandidates(tasks: any[], switchIndex: number, variables: any) {
    const ordinals = new Map<number, number>();
    const weights: number[] = [];
    let depth = 0;

    for (let index = switchIndex + 1; index < tasks.length; index++) {
        const task = tasks[index];
        if (task?.channel !== "switch") continue;

        if (task.method === "switch") {
            depth++;
            continue;
        }

        if (task.method === "end_switch") {
            if (depth === 0) break;
            depth--;
            continue;
        }

        if (depth !== 0 || task.method !== "case") continue;

        // ordinals only holds depth-0 case markers, so a hit means the
        // previous task is a case of this switch without a body in between.
        if (ordinals.has(index - 1)) {
            ordinals.set(index, ordinals.get(index - 1)!);
            continue;
        }

        const rawWeight = interpolateTemplateValue(task.data?.weight ?? task.weight, variables);
        const weight = rawWeight === undefined || rawWeight === null || rawWeight === ""
            ? 1
            : Number(rawWeight);

        ordinals.set(index, weights.length);
        weights.push(Number.isFinite(weight) && weight > 0 ? weight : 0);
    }

    return { ordinals, weights };
}

function pickWeightedIndex(weights: number[]): number {
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    if (total <= 0) return -1;

    let roll = Math.random() * total;

    for (let index = 0; index < weights.length; index++) {
        if (weights[index] <= 0) continue;
        roll -= weights[index];
        if (roll < 0) return index;
    }

    // Floating point safety: fall back to the last case with a weight.
    for (let index = weights.length - 1; index >= 0; index--) {
        if (weights[index] > 0) return index;
    }

    return -1;
}

function shouldExecute(controlStack: any[]): boolean {
    return controlStack.every(block => block.active);
}

function parentsShouldExecute(controlStack: any[]): boolean {
    return controlStack.slice(0, -1).every(block => block.active);
}

function buildNumericLoopValues(data: any = {}) {
    const from = Number(data.from);
    const to = Number(data.to);
    const requestedStep = data.step === undefined ? undefined : Number(data.step);

    if (!Number.isFinite(from) || !Number.isFinite(to)) {
        logWarn(`loop for requires numeric from and to`);
        return [];
    }

    const step = Number.isFinite(requestedStep) && requestedStep !== 0
        ? requestedStep
        : from <= to ? 1 : -1;

    // @ts-ignore
    if ((from < to && step < 0) || (from > to && step > 0)) {
        logWarn(`loop for step does not move from ${from} to ${to}`);
        return [];
    }

    const values = [];

    // @ts-ignore
    for (let value = from; step > 0 ? value <= to : value >= to; value += step) {
        values.push(value);
    }

    return values;
}

function normalizeLoopDataValues(value: any) {
    if (Array.isArray(value)) {
        return value;
    }

    if (value && typeof value === "object") {
        return Object.values(value);
    }

    if (typeof value === "string" && value.trim()) {
        try {
            const parsed = JSON.parse(value);

            if (Array.isArray(parsed)) return parsed;
            if (parsed && typeof parsed === "object") return Object.values(parsed);
        } catch (error) {
            return value
                .split(",")
                .map((item: string) => item.trim())
                .filter((item: string) => item.length > 0);
        }
    }

    return [];
}

function getLoopValues(data: any = {}, variables: any = {}) {
    if (data.from !== undefined && data.to !== undefined) {
        return buildNumericLoopValues(data);
    }

    if (data.data !== undefined) {
        const loopData = typeof data.data === "string"
            ? getNestedValue(variables, data.data) ?? data.data
            : data.data;

        return normalizeLoopDataValues(loopData);
    }

    if (data.values !== undefined) {
        return normalizeLoopDataValues(data.values);
    }

    return [];
}

function setLoopVariables(block: any, variables: any) {
    variables[block.key] = block.values[block.index];
}

export async function triggerMacro(name: string, variables: any = {}) {
    if (!macros[name]) {
        return false;
    }

    if (!variables) variables = {};

    variables = {
        ...getTemplateVariables(),
        ...getCachedVariables(),
        ...variables,
    }

    const tasks = macros[name]?.tasks ?? [];

    // ${user} / ${gifter} with follow, sub, mod, ... data, loaded only if used
    await attachTwitchUserVariables(variables, [tasks]);

    logNotice(`trigger ${tasks.length} tasks from ${name} macro`);

    const controlStack: any[] = [];

    for (let taskIndex = 0; taskIndex < tasks.length; taskIndex++) {
        const preTask = tasks[taskIndex];
        if (isMacroEventCancelled(variables)) {
            logWarn(`macro ${name} cancelled for event ${variables.eventUuid}`)
            return false
        }

        try {
            const task = interpolateMacroTask(preTask, variables);

            const activeSwitch = [...controlStack].reverse().find(item => item.type === "switch" && item.active);
            if (activeSwitch && task.channel !== "switch") {
                activeSwitch.caseBodyStarted = true;
            }

            if (task.channel === "condition") {
                logRegular(`test condition: ${task.method} ${task.check ?? ''}`);

                switch (task.method) {
                    case "if": {
                        const active =
                            shouldExecute(controlStack) &&
                            evaluateCondition(task.check, variables);

                        controlStack.push({
                            active,
                            branchTaken: active,
                        });

                        continue;
                    }

                    case "else_if": {
                        const block = controlStack[controlStack.length - 1];

                        if (!block) continue;

                        const parentActive = parentsShouldExecute(controlStack);

                        if (!parentActive || block.branchTaken) {
                            block.active = false;
                        } else {
                            const active = evaluateCondition(task.check, variables);

                            block.active = active;
                            block.branchTaken = active;
                        }

                        continue;
                    }

                    case "else": {
                        const block = controlStack[controlStack.length - 1];

                        if (!block) continue;

                        const parentActive = parentsShouldExecute(controlStack);

                        block.active = parentActive && !block.branchTaken;
                        block.branchTaken = true;

                        continue;
                    }

                    case "end_if": {
                        controlStack.pop();
                        continue;
                    }

                    case "end_macro": {
                        if (shouldExecute(controlStack)) {
                            return true;
                        }

                        continue;
                    }
                }
            }

            if (task.channel === "switch") {
                const parentSwitch = [...controlStack].reverse().find(item => item.type === "switch" && item.active);
                if (parentSwitch && task.method === "switch") {
                    parentSwitch.caseBodyStarted = true;
                }

                logRegular(`switch: ${task.method}`);

                switch (task.method) {
                    case "switch": {
                        const parentActive = shouldExecute(controlStack);
                        const data = task.data ?? {};
                        const input = data.input ?? task.input;
                        const random = data.random === true || data.random === "true";

                        let randomOrdinals: Map<number, number> | undefined;
                        let randomIndex = -1;

                        if (random && parentActive) {
                            const candidates = collectRandomSwitchCandidates(tasks, taskIndex, variables);
                            randomOrdinals = candidates.ordinals;
                            randomIndex = pickWeightedIndex(candidates.weights);

                            logRegular(randomIndex >= 0
                                ? `random switch picked case ${randomIndex + 1}/${candidates.weights.length}`
                                : `random switch has no selectable case`);
                        }

                        controlStack.push({
                            type: "switch",
                            active: false,
                            parentActive,
                            input,
                            random,
                            randomOrdinals,
                            randomIndex,
                            matched: false,
                            finished: false,
                            caseBodyStarted: false,
                        });

                        continue;
                    }

                    case "case": {
                        const block = controlStack[controlStack.length - 1];

                        if (!block || block.type !== "switch") {
                            continue;
                        }

                        if (!block.parentActive || block.finished) {
                            block.active = false;
                            block.caseBodyStarted = false;
                            continue;
                        }

                        // Automatic break: once a matched case has an actual body,
                        // reaching the next case ends the switch. Empty consecutive
                        // cases intentionally fall through and share the next body.
                        if (block.active && block.caseBodyStarted) {
                            block.active = false;
                            block.finished = true;
                            block.caseBodyStarted = false;
                            continue;
                        }

                        if (block.active && !block.caseBodyStarted) {
                            // A previous empty case matched, so keep falling through.
                            block.caseBodyStarted = false;
                            continue;
                        }

                        if (block.matched) {
                            block.active = false;
                            block.caseBodyStarted = false;
                            continue;
                        }

                        const data = task.data ?? {};
                        const caseInput = data.input ?? task.input;
                        const active = block.random
                            ? block.randomIndex >= 0 && block.randomOrdinals?.get(taskIndex) === block.randomIndex
                            : switchValuesMatch(block.input, caseInput);

                        block.active = active;
                        block.matched = active;
                        block.caseBodyStarted = false;
                        continue;
                    }

                    case "default": {
                        const block = controlStack[controlStack.length - 1];

                        if (!block || block.type !== "switch") {
                            continue;
                        }

                        if (!block.parentActive || block.finished) {
                            block.active = false;
                            block.caseBodyStarted = false;
                            continue;
                        }

                        if (block.active && block.caseBodyStarted) {
                            block.active = false;
                            block.finished = true;
                            block.caseBodyStarted = false;
                            continue;
                        }

                        if (block.active && !block.caseBodyStarted) {
                            // Empty matching case falls through into default.
                            block.caseBodyStarted = false;
                            continue;
                        }

                        block.active = !block.matched;
                        block.matched = block.matched || block.active;
                        block.caseBodyStarted = false;
                        continue;
                    }

                    case "break": {
                        if (!shouldExecute(controlStack)) {
                            continue;
                        }

                        const block = [...controlStack].reverse().find(item => item.type === "switch");

                        if (block) {
                            block.active = false;
                            block.finished = true;
                        }

                        continue;
                    }

                    case "end_switch": {
                        const block = controlStack[controlStack.length - 1];

                        if (block?.type === "switch") {
                            controlStack.pop();
                        }

                        continue;
                    }
                }
            }

            if (task.channel === "loop") {
                logRegular(`loop: ${task.method}`);

                switch (task.method) {
                    case "for": {
                        const parentActive = shouldExecute(controlStack);
                        const data = task.data ?? {};
                        const key = data.key ?? data.variable ?? "item";
                        const values = parentActive ? getLoopValues(data, variables) : [];
                        const active = parentActive && values.length > 0;

                        const block = {
                            type: "loop",
                            active,
                            key,
                            values,
                            index: 0,
                            startTaskIndex: taskIndex,
                        };

                        if (active) {
                            setLoopVariables(block, variables);
                        }

                        controlStack.push(block);
                        continue;
                    }

                    case "end_for": {
                        const block = controlStack[controlStack.length - 1];

                        if (!block || block.type !== "loop") {
                            continue;
                        }

                        block.index++;

                        if (block.index < block.values.length) {
                            setLoopVariables(block, variables);
                            taskIndex = block.startTaskIndex;
                        } else {
                            controlStack.pop();
                        }

                        continue;
                    }

                    case "break": {
                        if (!shouldExecute(controlStack)) {
                            continue;
                        }

                        const block = [...controlStack].reverse().find(item => item.type === "loop");

                        if (block) {
                            block.index = block.values.length;
                            block.active = false;
                        }

                        continue;
                    }

                    case "continue": {
                        if (!shouldExecute(controlStack)) {
                            continue;
                        }

                        const block = [...controlStack].reverse().find(item => item.type === "loop");

                        if (block) {
                            block.index++;

                            if (block.index < block.values.length) {
                                setLoopVariables(block, variables);
                                taskIndex = block.startTaskIndex;
                            } else {
                                block.index = block.values.length;
                                block.active = false;
                            }
                        }

                        continue;
                    }
                }
            }

            if (!shouldExecute(controlStack)) {
                continue;
            }

            await executeMacroTask(task, variables)
        } catch (error) {
            logWarn(`task failed:`);
            logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
        }
    }

    return true;
}


function evaluateCondition(check: any, variables: any) {
    if (typeof check === "boolean") {
        return check
    }
    if (typeof check !== "string" || !check.trim()) {
        return false;
    }

    const expression = check.replace(/\$\{([^}]+)\}/g, (_, path) => {
        const value = getNestedValue(variables, path.trim());

        if (typeof value === "string") {
            const normalized = value.trim().toLowerCase();

            if (normalized === "true") return "true";
            if (normalized === "false") return "false";
        }

        if (value === undefined) {
            return "undefined";
        }

        return JSON.stringify(value);
    });

    try {
        const result = Function(
            `"use strict"; return (${expression});`
        )();

        return Boolean(result);
    } catch (error) {
        return false;
    }
}