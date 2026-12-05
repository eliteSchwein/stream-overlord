import {getGiveawaySettings, getPrimaryChannel, getSystemConfigDirectory} from "../../helper/ConfigHelper";
import {Bot, BotCommandContext, createBotCommand} from "@twurple/easy-bot";
import fs from "fs";
import path from "path";
import * as yaml from "js-yaml";
import InfoCommand from "./commands/InfoCommand";
import {logRegular, logWarn} from "../../helper/LogHelper";
import SetGameCommand from "./commands/SetGameCommand";
import ToggleErrorMessageCommand from "./commands/ToggleErrorMessageCommand";
import {triggerMacro} from "../../helper/MacroHelper";
import {enqueueInteraction} from "../../helper/InteractionHelper";
import MusicCommand from "./commands/MusicCommand";
import GiveawayEnterCommand from "./commands/GiveawayEnterCommand";
import {hasModerator, hasVip} from "./helper/PermissionHelper";
import {
    getCommandRuntimeEnabled,
    isShowErrorMessage,
    resetCommandRuntimeStates,
    setCommandRuntimeEnabled,
    toggleCommandRuntimeEnabled,
} from "../../helper/CommandHelper";
import isShieldActive from "../../helper/ShieldHelper";
import {v4 as uuidv4} from "uuid";
import {linkMessageToEvent} from "../../helper/MessageEventLinkHelper";
import TwitchClient from "./Client";
import getWebsocketServer, {getTwitchClient, setReloadUpdate} from "../../App";
import {getAssetConfig} from "../../helper/AssetHelper";
import {addAlert} from "../../helper/AlertHelper";
import {translate} from "../../helper/LocaleHelper";
import {checkTwitchAccessRequirements, formatAccessDuration, formatSubTier} from "../../helper/TwitchAccessRequirementHelper";
import {stripEmotes} from "../../helper/DataHelper";
import {stripUrlsAndNormalizeWhitespace} from "../../helper/EmojiHelper";
import {buildTwitchUserObject} from "../../helper/TwitchUserInfoHelper";
import {attachTwitchUserVariables} from "../../helper/TwitchUserVariableHelper";
import FollowAgeCommand from "./commands/FollowAgeCommand";
import SubTimeCommand from "./commands/SubTimeCommand";
import CurrencyCommand from "./commands/CurrencyCommand";
import {
    chargeCommandCosts,
    findCurrency,
    getEnabledCurrencies,
    markCurrencyCommandsBuilt,
    normalizeCommandCosts,
} from "../../helper/database/CurrencyHelper";
function atomicWriteFileSync(filePath: string, content: string | Buffer, encoding: BufferEncoding = "utf8") {
    const directory = path.dirname(filePath);
    fs.mkdirSync(directory, {recursive: true});

    const previousMode = fs.existsSync(filePath)
        ? fs.statSync(filePath).mode & 0o777
        : undefined;
    const tempPath = path.join(
        directory,
        `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );

    let fd: number | undefined;

    try {
        fd = fs.openSync(tempPath, "wx");

        if (previousMode !== undefined) {
            fs.fchmodSync(fd, previousMode);
        }

        if (typeof content === "string") {
            fs.writeFileSync(fd, content, encoding);
        } else {
            fs.writeFileSync(fd, content);
        }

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
                // Ignore cleanup errors and preserve the original write error.
            }
        }

        try {
            fs.unlinkSync(tempPath);
        } catch {
            // The temp file may already have been renamed or may not exist.
        }

        throw error;
    }
}


type ConfigParam = {
    name: string;
    label?: string;
    displayName?: string;
    type: "number" | "string" | "subcommand" | "user" | "all";
    required?: boolean;
    subcommands?: { name: string }[];
};

type CommandConfigFileEntry = {
    name: string;
    path: string;
    type: "file" | "directory";
    extension?: string;
};

const COMMAND_FILE_EXTENSIONS = [".yaml", ".yml", ".json"];

let fileCommands: Record<string, any> = {};
let commandRuntimeOverrides: Record<string, any> = {};

const COMMAND_RUNTIME_SETTINGS = new Set([
    "userCooldown",
    "globalCooldown",
    "single_use",
    "user_list_mode",
    "users",
    "requiresBroadcaster",
    "requiresMod",
    "requiresVip",
    "requiresFollower",
    "minimumFollowSeconds",
    "requiresSubscriber",
    "minimumSubTier",
    "minimumSubMonths",
    "require_follower",
    "minimum_follow_seconds",
    "require_subscriber",
    "minimum_sub_tier",
    "minimum_sub_months",
]);

const COMMAND_REGISTRATION_SETTINGS = new Set([
    "aliases",
    "userCooldown",
    "globalCooldown",
]);

function notifyCommandsUpdate() {
    try {
        getWebsocketServer()?.send("notify_commands_update", {
            commands: getConfiguredCommands(),
        });
    } catch (error) {
        logWarn("failed to notify command update");
        logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
    }
}

async function reloadTwitchCommandsAfterChange(context: string) {
    const twitchClient = getTwitchClient();

    if (!twitchClient) {
        return;
    }

    try {
        await twitchClient.reloadCommands();
    } catch (error) {
        logWarn(`failed to reload Twitch commands after ${context}`);
        logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
        throw error;
    }
}


export default function buildCommands(bot: Bot, twitchClient?: TwitchClient) {
    let commands: any[] = [];

    commands = commands.concat(new InfoCommand(bot, twitchClient).register());
    commands = commands.concat(new SetGameCommand(bot, twitchClient).register());
    commands = commands.concat(new ToggleErrorMessageCommand(bot, twitchClient).register());
    commands = commands.concat(new MusicCommand(bot, twitchClient).register());
    commands = commands.concat(new GiveawayEnterCommand(bot, twitchClient).register());
    commands = commands.concat(new FollowAgeCommand(bot, twitchClient).register());
    commands = commands.concat(new SubTimeCommand(bot, twitchClient).register());

    commands = buildConfigCommands(commands, bot, twitchClient);
    commands = commands.concat(buildCurrencyCommands(commands, bot, twitchClient));

    commands.push(buildOverviewCommand(commands, twitchClient));

    return commands.filter((c) => c != null);
}

function buildCurrencyCommands(existing: any[], bot: Bot, twitchClient?: TwitchClient) {
    markCurrencyCommandsBuilt();

    const taken = new Set(existing.flatMap(entry => [entry?.name, ...(entry?.aliases ?? [])]).filter(Boolean));
    const commands: any[] = [];

    for (const currency of getEnabledCurrencies()) {
        if (!currency.command) continue;

        if (taken.has(currency.command)) {
            logWarn(`money system ${currency.key}: command !${currency.command} is already used - skipped`);
            continue;
        }

        taken.add(currency.command);
        commands.push(...(new CurrencyCommand(bot, twitchClient, currency).register() ?? []));
    }

    return commands;
}

function buildOverviewCommand(commands: any[], twitchClient?: TwitchClient) {
    return createBotCommand("commands", (params, context) => {
        const commandList = commands
            .filter((entry) => {
                if (!entry?.name) return false;

                const configuredCommand = fileCommands[entry.name];

                if (!configuredCommand) {
                    return true;
                }

                return getCommandRuntimeEnabled(
                    entry.name,
                    configuredCommand.enabled !== false,
                );
            })
            .map((entry) => entry.name)
            .join(", ");

        void twitchClient?.reply(
            translate("commands.overview", {commands: commandList}),
            context.msg.id,
            context.broadcasterId
        );
    });
}

export function getCommandDirectory() {
    return path.join(getSystemConfigDirectory(), "commands");
}

function ensureCommandDirectory() {
    fs.mkdirSync(getCommandDirectory(), { recursive: true });
}

function normalizeCommandPath(inputPath: string = "") {
    const normalized = path.normalize(String(inputPath || "")).replace(/^([/\\])+/, "");

    if (normalized === ".") return "";

    if (normalized.split(path.sep).includes("..")) {
        throw new Error("invalid command path");
    }

    return normalized;
}

function resolveCommandPath(inputPath: string = "") {
    ensureCommandDirectory();

    const commandDirectory = getCommandDirectory();
    const resolvedPath = path.resolve(commandDirectory, normalizeCommandPath(inputPath));

    if (resolvedPath !== commandDirectory && !resolvedPath.startsWith(`${commandDirectory}${path.sep}`)) {
        throw new Error("invalid command path");
    }

    return resolvedPath;
}

function isCommandFile(filePath: string) {
    return COMMAND_FILE_EXTENSIONS.includes(path.extname(filePath).toLowerCase());
}

function getCommandNameFromFile(filePath: string) {
    return path.basename(filePath, path.extname(filePath));
}

function parseCommandConfigContent(filePath: string, content: string) {
    const extension = path.extname(filePath).toLowerCase();

    if (extension === ".json") {
        return JSON.parse(content);
    }

    return yaml.load(content) ?? {};
}

function readCommandConfigFile(filePath: string) {
    return parseCommandConfigContent(filePath, fs.readFileSync(filePath, "utf8"));
}

function walkCommandFiles(directory: string): string[] {
    if (!fs.existsSync(directory)) return [];

    const result: string[] = [];

    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const entryPath = path.join(directory, entry.name);

        if (entry.isDirectory()) {
            result.push(...walkCommandFiles(entryPath));
            continue;
        }

        if (entry.isFile() && isCommandFile(entryPath)) {
            result.push(entryPath);
        }
    }

    return result;
}

function sanitizeCommandFileName(name: string) {
    return String(name)
            .trim()
            .replace(/[\\/]+/g, "_")
            .replace(/[^\p{L}\p{N}_.-]+/gu, "_")
            .replace(/^\.+/, "")
        || "command";
}

function getCommandNameFromConfig(filePath: string, commandConfig: any) {
    return normalizeString(commandConfig?.name) ?? getCommandNameFromFile(filePath);
}

function loadCommandsFromFiles() {
    ensureCommandDirectory();

    fileCommands = {};

    const commandDirectory = getCommandDirectory();
    const commandFiles = walkCommandFiles(commandDirectory);

    logRegular(`detected command config directory: ${commandDirectory}`);
    logRegular(`detected command config files: ${commandFiles.length}`);

    for (const filePath of commandFiles) {
        try {
            const commandConfig = readCommandConfigFile(filePath) as any;
            const commandName = getCommandNameFromConfig(filePath, commandConfig);

            if (!commandName) {
                logWarn(`skip command config without name: ${filePath}`);
                continue;
            }

            const relativeFile = path.relative(commandDirectory, filePath).replace(/\\/g, "/");

            fileCommands[commandName] = {
                ...commandConfig,
                file: relativeFile,
            };

            logRegular(
                `loaded command config: ${commandName} ` +
                `(file=${relativeFile}, macro=${commandConfig?.macro ?? `command_${commandName}`}, ` +
                `aliases=${normalizeArray(commandConfig?.alias ?? commandConfig?.aliases ?? []).join(",") || "-"}, ` +
                `params=${normalizeArray(commandConfig?.params ?? []).length})`
            );
        } catch (error) {
            logWarn(`failed to load command file ${filePath}`);
            logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
        }
    }

    commandRuntimeOverrides = {};
    resetCommandRuntimeStates(fileCommands);
    logRegular(`loaded command configs total: ${Object.keys(fileCommands).length}`);
}


function relativeCommandPath(filePath: string) {
    return path.relative(getCommandDirectory(), filePath).replace(/\\/g, "/");
}

function resolveExistingCommandFile(inputPathOrName: string = "") {
    if (!inputPathOrName) {
        throw new Error("command path or name is required");
    }

    const normalized = normalizeCommandPath(inputPathOrName);
    const directPath = resolveCommandPath(normalized);

    if (fs.existsSync(directPath)) {
        return directPath;
    }

    if (!path.extname(normalized)) {
        const yamlPath = resolveCommandPath(`${normalized}.yaml`);
        if (fs.existsSync(yamlPath)) return yamlPath;

        const ymlPath = resolveCommandPath(`${normalized}.yml`);
        if (fs.existsSync(ymlPath)) return ymlPath;

        const jsonPath = resolveCommandPath(`${normalized}.json`);
        if (fs.existsSync(jsonPath)) return jsonPath;

        for (const filePath of walkCommandFiles(getCommandDirectory())) {
            try {
                const commandConfig = readCommandConfigFile(filePath) as any;
                const commandName = getCommandNameFromConfig(filePath, commandConfig);

                if (commandName === normalized || getCommandNameFromFile(filePath) === normalized) {
                    return filePath;
                }
            } catch (error) {
                logWarn(`failed to inspect command file ${filePath}`);
                logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
            }
        }
    }

    throw new Error("command file not found");
}

function resolveEditableCommandFile(inputPathOrName: string = "") {
    if (!inputPathOrName) {
        throw new Error("command path or name is required");
    }

    try {
        return resolveExistingCommandFile(inputPathOrName);
    } catch (error) {
        const normalized = normalizeCommandPath(inputPathOrName);

        if (!path.extname(normalized)) {
            return resolveCommandPath(`${sanitizeCommandFileName(normalized)}.yaml`);
        }

        return resolveCommandPath(normalized);
    }
}

function normalizeCommandConfigForSave(filePath: string, commandConfig: any) {
    const commandName = getCommandNameFromConfig(filePath, commandConfig);
    const {message, ...cleanCommandConfig} = commandConfig ?? {};

    const normalizedConfig: any = {
        ...cleanCommandConfig,
        name: commandName,
        enabled: cleanCommandConfig?.enabled !== false,
        single_use: normalizeSingleUse(cleanCommandConfig?.single_use ?? cleanCommandConfig?.singleUse),
        user_list_mode: normalizeUserListMode(cleanCommandConfig?.user_list_mode ?? cleanCommandConfig?.userListMode),
        users: normalizeArray(
            cleanCommandConfig?.users ??
            cleanCommandConfig?.user_list ??
            cleanCommandConfig?.userList ??
            [],
        )
            .map(value => normalizeUserName(value))
            .filter(Boolean),
        bypass_interaction_queue: normalizeBoolean(cleanCommandConfig?.bypass_interaction_queue),
        strip_emotes: normalizeBoolean(cleanCommandConfig?.strip_emotes),
        strip_urls: normalizeBoolean(cleanCommandConfig?.strip_urls),
    };

    delete normalizedConfig.singleUse;
    delete normalizedConfig.userListMode;
    delete normalizedConfig.user_list;
    delete normalizedConfig.userList;

    const macro = normalizeString(cleanCommandConfig?.macro);
    const asset = normalizeString(cleanCommandConfig?.asset);

    if (macro) {
        normalizedConfig.macro = macro;
    } else {
        delete normalizedConfig.macro;
    }

    if (asset) {
        normalizedConfig.asset = asset;
    } else {
        delete normalizedConfig.asset;
    }

    return normalizedConfig;
}

function stringifyCommandConfigContent(filePath: string, commandConfig: any) {
    const extension = path.extname(filePath).toLowerCase();

    if (extension === ".json") {
        return `${JSON.stringify(commandConfig, null, 4)}\n`;
    }

    return yaml.dump(commandConfig, {
        noRefs: true,
        lineWidth: -1,
        sortKeys: false,
    });
}

function getEffectiveCommandConfig(name: string) {
    const command = fileCommands[name];

    if (!command) {
        return undefined;
    }

    return {
        ...command,
        ...(commandRuntimeOverrides[name] ?? {}),
    };
}

function normalizeRuntimeCommandSetting(setting: string, value: any) {
    switch (setting) {
        case "users":
            return normalizeRuntimeArray(value)
                .map(entry => String(entry ?? "").trim())
                .filter(Boolean);

        case "userCooldown":
        case "globalCooldown":
        case "minimumFollowSeconds":
        case "minimumSubTier":
        case "minimumSubMonths":
        case "minimum_follow_seconds":
        case "minimum_sub_tier":
        case "minimum_sub_months": {
            if (value === "" || value === null || value === undefined) {
                return undefined;
            }

            const numberValue = Number(value);

            if (!Number.isFinite(numberValue) || numberValue < 0) {
                throw new Error(`${setting} must be a positive number`);
            }

            return numberValue;
        }

        case "single_use":
            return normalizeSingleUse(value);

        case "user_list_mode":
            return normalizeUserListMode(value);

        case "requiresBroadcaster":
        case "requiresMod":
        case "requiresVip":
        case "requiresFollower":
        case "requiresSubscriber":
        case "require_follower":
        case "require_subscriber":
            return normalizeBoolean(value);

        default:
            throw new Error(`unsupported command runtime setting: ${setting}`);
    }
}

function normalizeRuntimeArray(value: any): any[] {
    if (Array.isArray(value)) {
        return value;
    }

    if (value === undefined || value === null || value === "") {
        return [];
    }

    if (typeof value === "string") {
        const trimmed = value.trim();

        if (!trimmed) {
            return [];
        }

        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
            try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) return parsed;
            } catch {
                // Fall through to comma/newline parsing.
            }
        }

        return trimmed
            .split(/[,\n]/)
            .map(entry => entry.trim())
            .filter(Boolean);
    }

    return [value];
}

function normalizeBoolean(value: any): boolean {
    if (typeof value === "boolean") {
        return value;
    }

    const normalized = String(value ?? "").trim().toLowerCase();

    if (["true", "1", "yes", "on", "enable", "enabled"].includes(normalized)) {
        return true;
    }

    if (["false", "0", "no", "off", "disable", "disabled"].includes(normalized)) {
        return false;
    }

    return Boolean(value);
}

export async function setConfiguredCommandRuntimeSettings(
    name: string,
    settings: Record<string, any>,
) {
    const commandName = String(name ?? "").trim().replace(/^!+/, "");

    if (!commandName) {
        throw new Error("command name is required");
    }

    if (!fileCommands[commandName]) {
        throw new Error(`command not found: ${commandName}`);
    }

    const entries = Object.entries(settings ?? {});

    if (entries.length === 0) {
        return getConfiguredCommands()[commandName];
    }

    const normalizedSettings: Record<string, any> = {};
    let needsReload = false;

    for (const [setting, value] of entries) {
        if (!COMMAND_RUNTIME_SETTINGS.has(setting)) {
            throw new Error(`unsupported command runtime setting: ${setting}`);
        }

        normalizedSettings[setting] = normalizeRuntimeCommandSetting(setting, value);

        if (COMMAND_REGISTRATION_SETTINGS.has(setting)) {
            needsReload = true;
        }
    }

    commandRuntimeOverrides[commandName] = {
        ...(commandRuntimeOverrides[commandName] ?? {}),
        ...normalizedSettings,
    };

    logRegular(
        `command ${commandName} temporary settings = ${JSON.stringify(normalizedSettings)}`
    );

    notifyCommandsUpdate();

    if (needsReload) {
        await reloadTwitchCommandsAfterChange(
            `changing temporary command settings for ${commandName}`,
        );
    }

    return {
        ...getConfiguredCommands()[commandName],
        runtime_settings: commandRuntimeOverrides[commandName] ?? {},
    };
}

export async function setConfiguredCommandRuntimeSetting(
    name: string,
    setting: string,
    value: any,
) {
    return setConfiguredCommandRuntimeSettings(name, {
        [String(setting ?? "").trim()]: value,
    });
}

export async function resetConfiguredCommandRuntimeSetting(
    name: string,
    setting?: string,
) {
    const commandName = String(name ?? "").trim().replace(/^!+/, "");
    const normalizedSetting = String(setting ?? "").trim();

    if (!commandName) {
        throw new Error("command name is required");
    }

    const commandConfig = fileCommands[commandName];

    if (!commandConfig) {
        throw new Error(`command not found: ${commandName}`);
    }

    if (!normalizedSetting) {
        const previousOverrides = commandRuntimeOverrides[commandName] ?? {};
        const needsReload = Object.keys(previousOverrides)
            .some(key => COMMAND_REGISTRATION_SETTINGS.has(key));

        delete commandRuntimeOverrides[commandName];
        setCommandRuntimeEnabled(commandName, commandConfig.enabled !== false);

        logRegular(`command ${commandName} temporary settings reset`);
        notifyCommandsUpdate();

        if (needsReload) {
            await reloadTwitchCommandsAfterChange(
                `resetting temporary command settings for ${commandName}`,
            );
        }

        return getConfiguredCommands()[commandName];
    }

    if (normalizedSetting === "enabled") {
        setCommandRuntimeEnabled(commandName, commandConfig.enabled !== false);
        logRegular(`command ${commandName} temporary enabled state reset`);
        notifyCommandsUpdate();
        return getConfiguredCommands()[commandName];
    }

    if (!COMMAND_RUNTIME_SETTINGS.has(normalizedSetting)) {
        throw new Error(`unsupported command runtime setting: ${normalizedSetting}`);
    }

    const hadOverride = Object.prototype.hasOwnProperty.call(
        commandRuntimeOverrides[commandName] ?? {},
        normalizedSetting,
    );

    if (commandRuntimeOverrides[commandName]) {
        delete commandRuntimeOverrides[commandName][normalizedSetting];

        if (Object.keys(commandRuntimeOverrides[commandName]).length === 0) {
            delete commandRuntimeOverrides[commandName];
        }
    }

    if (hadOverride) {
        logRegular(`command ${commandName} temporary setting ${normalizedSetting} reset`);
        notifyCommandsUpdate();

        if (COMMAND_REGISTRATION_SETTINGS.has(normalizedSetting)) {
            await reloadTwitchCommandsAfterChange(
                `resetting temporary command setting ${normalizedSetting} for ${commandName}`,
            );
        }
    }

    return getConfiguredCommands()[commandName];
}

export function setConfiguredCommandRuntimeEnabled(
    name: string,
    enabled: boolean,
) {
    const commandName = String(name ?? "").trim().replace(/^!+/, "");

    if (!commandName) {
        throw new Error("command name is required");
    }

    const commandConfig = fileCommands[commandName];

    if (!commandConfig) {
        throw new Error(`command not found: ${commandName}`);
    }

    setCommandRuntimeEnabled(commandName, enabled);
    logRegular(`command ${commandName} temporarily ${enabled ? "enabled" : "disabled"}`);
    notifyCommandsUpdate();

    return getConfiguredCommands()[commandName];
}

export function toggleConfiguredCommandRuntimeEnabled(name: string) {
    const commandName = String(name ?? "").trim().replace(/^!+/, "");

    if (!commandName) {
        throw new Error("command name is required");
    }

    const commandConfig = fileCommands[commandName];

    if (!commandConfig) {
        throw new Error(`command not found: ${commandName}`);
    }

    const enabled = toggleCommandRuntimeEnabled(
        commandName,
        commandConfig.enabled !== false,
    );

    logRegular(`command ${commandName} temporarily ${enabled ? "enabled" : "disabled"}`);
    notifyCommandsUpdate();

    return {
        ...getConfiguredCommands()[commandName],
        runtime_enabled: enabled,
    };
}

export function resolveCommandName(name: string) {
    const normalized = String(name ?? "").trim().replace(/^!+/, "").toLowerCase();
    if (!normalized) return undefined;

    const giveawayCommand = getGiveawaySettings().giveawayCommand.toLowerCase();
    if (normalized === giveawayCommand) {
        return getGiveawaySettings().giveawayCommand;
    }

    for (const commandName of Object.keys(fileCommands)) {
        if (commandName.toLowerCase() === normalized) {
            return commandName;
        }

        const commandConfig = getEffectiveCommandConfig(commandName) ?? fileCommands[commandName];
        const aliases = normalizeArray(commandConfig?.alias ?? commandConfig?.aliases ?? [])
            .map(alias => String(alias ?? "").trim().replace(/^!+/, "").toLowerCase())
            .filter(Boolean);

        if (aliases.includes(normalized)) {
            return commandName;
        }
    }

    return undefined;
}

export function isCommandPresent(name: string) {
    return resolveCommandName(name) !== undefined;
}

export function getConfiguredCommands() {
    return Object.fromEntries(
        Object.entries(fileCommands).map(([name, command]) => [
            name,
            {
                ...command,
                runtime_enabled: getCommandRuntimeEnabled(
                    name,
                    command?.enabled !== false,
                ),
                runtime_settings: {
                    ...(commandRuntimeOverrides[name] ?? {}),
                },
            },
        ]),
    );
}

export function listCommandFiles(inputPath: string = ""): CommandConfigFileEntry[] {
    const directory = resolveCommandPath(inputPath);

    if (!fs.existsSync(directory)) {
        return [];
    }

    if (!fs.statSync(directory).isDirectory()) {
        throw new Error("command path is not a directory");
    }

    return fs.readdirSync(directory, { withFileTypes: true })
        .filter(entry => entry.isDirectory() || (entry.isFile() && isCommandFile(entry.name)))
        .map(entry => ({
            name: entry.name,
            path: path.join(normalizeCommandPath(inputPath), entry.name).replace(/\\/g, "/"),
            type: entry.isDirectory() ? "directory" : "file",
            extension: entry.isFile() ? path.extname(entry.name).replace(/^\./, "") : undefined,
        }))
        .sort((a, b) => {
            if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
            return a.name.localeCompare(b.name);
        });
}


export function readCommandFile(inputPathOrName: string) {
    const filePath = resolveExistingCommandFile(inputPathOrName);

    if (!fs.statSync(filePath).isFile()) {
        throw new Error("command file not found");
    }

    if (!isCommandFile(filePath)) {
        throw new Error("unsupported command file type");
    }

    return {
        path: relativeCommandPath(filePath),
        content: fs.readFileSync(filePath, "utf8"),
    };
}

export async function editCommandFile(inputPathOrName: string, content: string) {
    setReloadUpdate(false);

    try {
        const filePath = resolveEditableCommandFile(inputPathOrName);

        if (!isCommandFile(filePath)) {
            throw new Error("command file must be .yaml, .yml or .json");
        }

        const previousContent = fs.existsSync(filePath) && fs.statSync(filePath).isFile()
            ? fs.readFileSync(filePath, "utf8")
            : undefined;
        const nextContent = String(content ?? "");

        if (previousContent !== undefined && !nextContent.trim()) {
            throw new Error("refusing to overwrite existing command with empty content");
        }

        const parsedContent = parseCommandConfigContent(filePath, nextContent);
        const normalizedContent = normalizeCommandConfigForSave(filePath, parsedContent);
        const fileContent = stringifyCommandConfigContent(filePath, normalizedContent);

        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        atomicWriteFileSync(filePath, fileContent, "utf8");

        loadCommandsFromFiles();
        notifyCommandsUpdate();

        await reloadTwitchCommandsAfterChange("saving command file");

        return {
            path: relativeCommandPath(filePath),
        };
    } finally {
        setReloadUpdate(true);
    }
}

export async function deleteCommandFile(inputPathOrName: string) {
    setReloadUpdate(false);

    try {
        const filePath = resolveExistingCommandFile(inputPathOrName);
        const relativePath = relativeCommandPath(filePath);

        if (fs.statSync(filePath).isDirectory()) {
            fs.rmSync(filePath, { recursive: true, force: true });
        } else {
            fs.unlinkSync(filePath);
        }

        loadCommandsFromFiles();
        notifyCommandsUpdate();

        await reloadTwitchCommandsAfterChange("deleting command file");

        return {
            path: relativePath,
        };
    } finally {
        setReloadUpdate(true);
    }
}

export async function moveCommandFile(source: string, target: string) {
    setReloadUpdate(false);

    try {
        const sourcePath = resolveCommandPath(source);
        const targetPath = resolveCommandPath(target);

        if (!fs.existsSync(sourcePath)) {
            throw new Error("source command path not found");
        }

        if (fs.existsSync(targetPath)) {
            throw new Error("target command path already exists");
        }

        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.renameSync(sourcePath, targetPath);

        loadCommandsFromFiles();
        notifyCommandsUpdate();

        await reloadTwitchCommandsAfterChange("moving command file");

        return {
            source: normalizeCommandPath(source).replace(/\\/g, "/"),
            target: normalizeCommandPath(target).replace(/\\/g, "/"),
        };
    } finally {
        setReloadUpdate(true);
    }
}

type CommandUploadFile = {
    originalname?: string;
    buffer?: Buffer;
};

function sanitizeCommandUploadFileName(name: string) {
    const extension = path.extname(name).toLowerCase();
    const baseName = path.basename(name, extension);

    return `${sanitizeCommandFileName(baseName)}${extension || ".yaml"}`;
}

export async function addCommandFilesFromUpload(files: CommandUploadFile[] = [], targetPath: string = "") {
    setReloadUpdate(false);

    try {
        ensureCommandDirectory();

        const targetDirectory = resolveCommandPath(targetPath);
        fs.mkdirSync(targetDirectory, { recursive: true });

        const added: CommandConfigFileEntry[] = [];

        for (const file of files) {
            if (!file?.buffer) continue;

            const originalName = file.originalname ?? "command.yaml";
            const fileName = sanitizeCommandUploadFileName(originalName);
            const extension = path.extname(fileName).toLowerCase();

            if (!COMMAND_FILE_EXTENSIONS.includes(extension)) {
                throw new Error(`unsupported command file type: ${originalName}`);
            }

            const filePath = path.join(targetDirectory, fileName);
            const resolvedFilePath = path.resolve(filePath);

            if (resolvedFilePath !== getCommandDirectory() && !resolvedFilePath.startsWith(`${getCommandDirectory()}${path.sep}`)) {
                throw new Error("invalid command upload path");
            }

            const parsedContent = parseCommandConfigContent(resolvedFilePath, file.buffer.toString("utf8"));
            const normalizedContent = normalizeCommandConfigForSave(resolvedFilePath, parsedContent);
            const fileContent = stringifyCommandConfigContent(resolvedFilePath, normalizedContent);

            atomicWriteFileSync(resolvedFilePath, fileContent, "utf8");

            added.push({
                name: path.basename(resolvedFilePath),
                path: relativeCommandPath(resolvedFilePath),
                type: "file",
                extension: extension.replace(/^\./, ""),
            });
        }

        loadCommandsFromFiles();
        notifyCommandsUpdate();

        await reloadTwitchCommandsAfterChange("uploading command files");

        return added;
    } finally {
        setReloadUpdate(true);
    }
}

function buildConfigCommands(commands: any[], bot: Bot, twitchClient: TwitchClient) {
    if (Object.keys(fileCommands).length === 0) {
        loadCommandsFromFiles();
    }

    const commandNames = Object.keys(fileCommands);

    logRegular(`register configured commands: ${commandNames.length}`);

    const giveawayCommand = getGiveawaySettings().giveawayCommand
        .trim()
        .replace(/^!+/, "")
        .toLowerCase();

    for (const command of commandNames) {
        const config = getEffectiveCommandConfig(command) ?? fileCommands[command];
        const normalizedCommand = String(command ?? "")
            .trim()
            .replace(/^!+/, "")
            .toLowerCase();
        const normalizedAliases = normalizeArray(config?.alias ?? config?.aliases ?? [])
            .map(alias => String(alias ?? "").trim().replace(/^!+/, "").toLowerCase())
            .filter(Boolean);

        // giveawayCommand is a reserved command handled by GiveawayEnterCommand.
        // Never register a normal configured command (or one of its aliases) on
        // the same trigger, otherwise EasyBot dispatches both handlers.
        if (normalizedCommand === giveawayCommand || normalizedAliases.includes(giveawayCommand)) {
            logWarn(
                `skip configured command ${command}: name or alias conflicts with giveaway command ${getGiveawaySettings().giveawayCommand}`
            );
            continue;
        }

        logRegular(
            `register command file: ${command} ` +
            `(file=${config?.file ?? "-"}, macro=${config?.macro ?? "-"}, ` +
            `aliases=${normalizeArray(config?.alias ?? config?.aliases ?? []).join(",") || "-"})`
        );

        commands.push(buildConfigCommand(command, config, bot, twitchClient));
    }

    return commands;
}

function buildConfigCommand(command: string, option: any, bot: Bot, twitchClient: TwitchClient) {
    const registrationOption = getEffectiveCommandConfig(command) ?? option;
    const aliases = normalizeArray(registrationOption.alias ?? registrationOption.aliases ?? []);

    const commandOptions: any = {
        aliases,
        userCooldown: registrationOption.userCooldown,
        globalCooldown: registrationOption.globalCooldown,
    };

    let globallyUsed = false;
    const usedByUsers = new Set<string>();

    return createBotCommand(command, async (rawParam: string[], context: BotCommandContext) => {
        try {
            const currentOption = getEffectiveCommandConfig(command) ?? option;

            if (!getCommandRuntimeEnabled(command, currentOption.enabled !== false)) {
                return;
            }

            const paramConfig = normalizeArray(currentOption.params ?? []) as ConfigParam[];
            const macro = normalizeString(currentOption.macro);
            const assetName = normalizeString(currentOption.asset);
            const bypassInteractionQueue = normalizeBoolean(currentOption.bypass_interaction_queue);
            const stripEmotesEnabled = normalizeBoolean(currentOption.strip_emotes);
            const stripUrlsEnabled = normalizeBoolean(currentOption.strip_urls);
            const singleUse = normalizeSingleUse(currentOption.single_use ?? currentOption.singleUse);
            const userListMode = normalizeUserListMode(
                currentOption.user_list_mode ?? currentOption.userListMode
            );
            const userList = new Set(
                normalizeArray(currentOption.users ?? currentOption.user_list ?? currentOption.userList ?? [])
                    .map(value => normalizeUserName(value))
                    .filter(Boolean),
            );

            logRegular(`command by ${context.userName} in ${context.broadcasterName}: ${command} ${rawParam.join(" ")}`);

            if (currentOption.enforceSame || currentOption.enforce_primary) {
                const primaryChannel = getPrimaryChannel();

                if (context.broadcasterId !== primaryChannel.id) {
                    return;
                }
            }

            const normalizedUserName = normalizeUserName(context.userName);
            const singleUseUserKey = String(context.userId || normalizedUserName);

            if (
                (userListMode === "blacklist" && userList.has(normalizedUserName)) ||
                (userListMode === "whitelist" && !userList.has(normalizedUserName))
            ) {
                await replyCommandUnavailable(context);
                return;
            }

            if (singleUse === "global" && globallyUsed) {
                await replyCommandAlreadyUsed(context);
                return;
            }

            if (singleUse === "user" && usedByUsers.has(singleUseUserKey)) {
                await replyCommandAlreadyUsed(context);
                return;
            }

            if (currentOption.requiresBroadcaster && context.broadcasterId !== context.userId) {
                await replyPermissionError(context);
                return;
            }

            if (
                currentOption.requiresMod &&
                !hasModerator(context.broadcasterName, context.userId) &&
                context.broadcasterId !== context.userId
            ) {
                await replyPermissionError(context);
                return;
            }

            if (
                currentOption.requiresVip &&
                !hasVip(context.broadcasterName, context.userId) &&
                context.broadcasterId !== context.userId
            ) {
                await replyPermissionError(context);
                return;
            }

            const accessResult = await checkTwitchAccessRequirements({
                userId: context.userId,
                userName: context.userName,
                channelName: context.broadcasterName,
                broadcasterId: context.broadcasterId,
                badgeInfo: (context.msg as any)?.userInfo?.badgeInfo,
                requirements: currentOption,
            });

            if (!accessResult.allowed) {
                if (isShowErrorMessage()) {
                    const data = accessResult.data ?? {};
                    await replyWithFallback(context, translate(
                        `eligibility.${accessResult.code ?? "user_not_found"}`,
                        {
                            duration: formatAccessDuration(data.required_seconds ?? 0),
                            months: data.required_months ?? 0,
                            tier: formatSubTier(data.required_tier ?? 1000),
                        },
                    ));
                }
                return;
            }

            if (
                isShieldActive() &&
                !hasModerator(context.broadcasterName, context.userId) &&
                context.broadcasterId !== context.userId
            ) {
                if (twitchClient && context.msg?.id) {
                    await twitchClient.reply(
                        translate("commands.shield_active"),
                        context.msg.id,
                        context.broadcasterId
                    );
                } else {
                    await context.reply(translate("commands.shield_active"));
                }

                return;
            }

            const parsedParams = await parseConfigParams(command, rawParam, context, bot, paramConfig);
            if (!parsedParams.ok) return;

            for (const paramOptions of paramConfig) {
                if (paramOptions.type !== "all" && paramOptions.type !== "string") continue;

                const currentValue = parsedParams.params[paramOptions.name];
                if (typeof currentValue !== "string") continue;

                let value = currentValue;
                if (stripEmotesEnabled) value = stripEmotes(value, context as any);
                if (stripUrlsEnabled) value = stripUrlsAndNormalizeWhitespace(value);
                parsedParams.params[paramOptions.name] = value;
            }

            // Charged last, so nobody pays for a command that is rejected anyway.
            // The broadcaster always uses commands for free.
            const costs = normalizeCommandCosts(currentOption.costs ?? currentOption.cost);
            let paidCosts: any[] = [];

            if (costs.length && context.userId !== context.broadcasterId) {
                const payment = await chargeCommandCosts(
                    {id: context.userId, login: context.userName, display_name: context.userDisplayName},
                    costs,
                    `command !${command}`,
                );

                if (!payment.success) {
                    if (payment.reason === "insufficient_funds" && payment.cost) {
                        await replyWithFallback(context, translate("currency.command_insufficient_funds", {
                            user: context.userDisplayName,
                            command,
                            price: formatCommandCosts(costs),
                            balance: payment.cost.balance,
                            currency: payment.cost.currency_name,
                        }));
                    } else if (payment.reason === "database_unavailable") {
                        await replyWithFallback(context, translate("currency.unavailable"));
                    } else {
                        logWarn(`command ${command} has a cost in an unknown money system - command blocked`);
                    }

                    return;
                }

                paidCosts = payment.costs;

                if (paidCosts.length) {
                    logRegular(`command ${command}: ${context.userName} paid ${formatCommandCosts(costs)}`);
                }
            }

            if (singleUse === "global") {
                globallyUsed = true;
            } else if (singleUse === "user") {
                usedByUsers.add(singleUseUserKey);
            }

            const eventUuid = `command_${uuidv4()}`;

            linkMessageToEvent(context.msg?.id, eventUuid);

            const commandContext = {
                messageId: context.msg?.id,
                userId: context.userId,
                userName: context.userName,
                userDisplayName: context.userDisplayName,
                broadcasterId: context.broadcasterId,
                broadcasterName: context.broadcasterName,
            };

            const data = {
                eventUuid,
                command,
                params: parsedParams.params,
                // Keep the structured context while also exposing its common
                // fields directly for template-friendly access.
                ...commandContext,
                context: commandContext,
                // [{currency, currency_name, amount, balance}] - balance after paying.
                costs: paidCosts,
                ...parsedParams.params,
            };

            logRegular(`command by ${context.userName} in ${context.broadcasterName}: ${command} ${rawParam.join(" ")}`);

            const configuredAsset = assetName ? getAssetConfig(assetName) : undefined;

            if (assetName && !configuredAsset) {
                logWarn(`command ${command} asset was not found: ${assetName}`);
            }

            if (configuredAsset || macro) {
                const execute = async (interactionUuid?: string) => {
                    const interactionVariables = {
                        ...data,
                        ...(interactionUuid ? {interactionUuid} : {}),
                    };

                    if (configuredAsset) {
                        await attachTwitchUserVariables(interactionVariables, [configuredAsset]);
                    }

                    if (configuredAsset && assetName) {
                        addAlert({
                            asset: assetName,
                            sound: configuredAsset.sound,
                            duration: configuredAsset.duration ?? 15,
                            color: configuredAsset.color,
                            icon: configuredAsset.icon,
                            message: configuredAsset.message ?? "",
                            "event-uuid": eventUuid,
                            ...(interactionUuid ? {interaction_uuid: interactionUuid} : {}),
                            speak: false,
                            video: configuredAsset.video,
                            wled: configuredAsset.wled,
                            volume: configuredAsset.volume,
                            image: configuredAsset.image,
                            channel: configuredAsset.channel,
                            start_macros: configuredAsset.start_macros ?? [],
                            idle_macros: configuredAsset.idle_macros ?? [],
                            end_macros: configuredAsset.end_macros ?? [],
                            variables: {
                                ...interactionVariables,
                                asset: assetName,
                            },
                        });

                        logRegular(`command ${command} triggered asset: ${assetName}`);
                    }

                    if (macro) {
                        await triggerMacro(macro, interactionVariables);
                    }
                };

                if (bypassInteractionQueue) {
                    await execute();
                } else {
                    enqueueInteraction({
                        uuid: eventUuid,
                        name: `Command: !${command}`,
                        source: "command",
                        estimatedDuration: configuredAsset && !macro ? Number(configuredAsset.duration ?? 15) || 0 : 0,
                        execute: async () => execute(eventUuid),
                    });
                }
            }
        } catch (error) {
            logWarn(`command ${command} failed:`);
            logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
        }
    }, commandOptions);
}

function formatCommandCosts(costs: {currency: string; amount: number}[]) {
    return costs
        .map(cost => `${cost.amount} ${findCurrency(cost.currency)?.name ?? cost.currency}`)
        .join(" + ");
}

function normalizeSingleUse(value: any): "none" | "user" | "global" {
    const normalized = String(value ?? "none").trim().toLowerCase();

    if (normalized === "user" || normalized === "global") {
        return normalized;
    }

    return "none";
}

function normalizeUserListMode(value: any): "none" | "blacklist" | "whitelist" {
    const normalized = String(value ?? "none").trim().toLowerCase();

    if (normalized === "blacklist" || normalized === "whitelist") {
        return normalized;
    }

    return "none";
}

function normalizeUserName(value: any): string {
    return String(value ?? "")
        .trim()
        .replace(/^@+/, "")
        .toLowerCase();
}

async function parseConfigParams(
    command: string,
    rawParam: string[],
    context: BotCommandContext,
    bot: Bot,
    paramConfig: ConfigParam[],
): Promise<{ ok: true; params: any } | { ok: false }> {
    const params: any = {};

    for (const paramOptions of paramConfig) {
        if (paramOptions.required === undefined) {
            paramOptions.required = true;
        }
    }

    const requiredParams = paramConfig.filter((p) => p.required);

    if (rawParam.length < requiredParams.length) {
        await replyMissingParamError(command, rawParam, context, rawParam.length, paramConfig[rawParam.length]);
        return { ok: false };
    }

    const firstParamOptions = paramConfig[0];

    if (firstParamOptions?.type === "all") {
        const data = rawParam.join(" ");

        if (firstParamOptions.required !== false && data.trim() === "") {
            await replyParamSyntaxError(command, rawParam, context, 0, firstParamOptions);
            return { ok: false };
        }

        params[firstParamOptions.name] = data;
        return { ok: true, params };
    }

    let paramIndex = 0;

    for (const paramPartial of rawParam) {
        const paramOptions = paramConfig[paramIndex];

        if (!paramOptions) continue;

        if (paramOptions.type === "number") {
            const number = Number(paramPartial);

            if (isNaN(number)) {
                await replyParamSyntaxError(command, rawParam, context, paramIndex, paramOptions);
                return { ok: false };
            }

            params[paramOptions.name] = number;
            paramIndex++;
            continue;
        }

        if (paramOptions.type === "user") {
            let userName = paramPartial;
            if (userName.startsWith("@")) userName = userName.substring(1);

            const user = await bot.api.users.getUserByName(userName);

            if (!user) {
                await replyParamSyntaxError(command, rawParam, context, paramIndex, paramOptions);
                return { ok: false };
            }

            params[paramOptions.name] = await buildTwitchUserObject(user);

            paramIndex++;
            continue;
        }

        if (paramOptions.type === "subcommand") {
            const validSubcommands = (paramOptions.subcommands ?? []).map((s) => s.name);

            if (!validSubcommands.includes(paramPartial)) {
                await replyInvalidSubcommand(command, rawParam, context, paramIndex, validSubcommands, paramOptions);
                return { ok: false };
            }

            params[paramOptions.name] = paramPartial;
            paramIndex++;
            continue;
        }

        params[paramOptions.name] = paramPartial;
        paramIndex++;
    }

    return { ok: true, params };
}

function normalizeString(value: any): string | undefined {
    if (value === undefined || value === null) return undefined;

    if (typeof value !== "string") return String(value);

    const trimmed = value.trim();

    if (
        (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
        return trimmed.substring(1, trimmed.length - 1);
    }

    return trimmed;
}

function normalizeArray(value: any): any[] {
    if (Array.isArray(value)) return value;

    if (value === undefined || value === null || value === "") return [];

    if (typeof value === "string") {
        try {
            const parsed = JSON.parse(value);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }

    return [];
}

function getConfigParamDisplayName(paramOptions: ConfigParam | undefined, index: number) {
    return String(paramOptions?.label ?? paramOptions?.displayName ?? paramOptions?.name ?? `param${index + 1}`);
}

function getConfigParamRequirement(paramOptions: ConfigParam | undefined) {
    const type = String(paramOptions?.type ?? "string");

    if (type === "user") return translate("commands.param_requirement_user");
    if (type === "number") return translate("commands.param_requirement_number");
    if (type === "subcommand") {
        const subcommands = (paramOptions?.subcommands ?? []).map((entry) => entry.name).join(", ");
        return translate("commands.param_requirement_subcommand", {subcommands});
    }

    return translate("commands.param_requirement_text");
}

async function replyInvalidSubcommand(
    command: string,
    param: string[],
    context: BotCommandContext,
    index: number,
    validSubcommands: string[],
    paramOptions?: ConfigParam,
) {
    logWarn(`invalid param at ${index} by ${context.userName} in ${context.broadcasterName}: ${command} ${param.join(" ")}`);

    await replyWithFallback(
        context,
        translate("commands.invalid_param_detail", {
            command,
            name: getConfigParamDisplayName(paramOptions, index),
            requirement: translate("commands.param_requirement_subcommand", {subcommands: validSubcommands.join(", ")}),
        }),
    );
}

async function replyMissingParamError(
    command: string,
    param: string[],
    context: BotCommandContext,
    index: number,
    paramOptions?: ConfigParam,
) {
    logWarn(`missing param at ${index} by ${context.userName} in ${context.broadcasterName}: ${command} ${param.join(" ")}`);

    await replyWithFallback(
        context,
        translate("commands.missing_param_detail", {
            command,
            name: getConfigParamDisplayName(paramOptions, index),
            requirement: getConfigParamRequirement(paramOptions),
        }),
    );
}

async function replyParamSyntaxError(
    command: string,
    param: string[],
    context: BotCommandContext,
    index: number,
    paramOptions?: ConfigParam,
) {
    logWarn(`invalid param at ${index} by ${context.userName} in ${context.broadcasterName}: ${command} ${param.join(" ")}`);

    await replyWithFallback(
        context,
        translate("commands.invalid_param_detail", {
            command,
            name: getConfigParamDisplayName(paramOptions, index),
            requirement: getConfigParamRequirement(paramOptions),
        }),
    );
}

async function replyPermissionError(
    context: BotCommandContext,
) {
    logWarn(`permission denied: ${context.userName} in ${context.broadcasterName}`);
    if (!isShowErrorMessage()) return;

    await replyWithFallback(
        context,
        "du hast keine Berechtigung auf diesen Befehl!",
    );
}

async function replyCommandUnavailable(
    context: BotCommandContext,
) {
    logWarn(`command unavailable for ${context.userName} in ${context.broadcasterName}`);
    if (!isShowErrorMessage()) return;

    await replyWithFallback(
        context,
        translate("commands.permission_denied"),
    );
}

async function replyCommandAlreadyUsed(
    context: BotCommandContext,
) {
    logWarn(`single-use command already used by ${context.userName} in ${context.broadcasterName}`);
    if (!isShowErrorMessage()) return;

    await replyWithFallback(
        context,
        translate("commands.already_used"),
    );
}

async function replyWithFallback(
    context: BotCommandContext,
    message: string,
) {
    const twitchClient = getTwitchClient()
    if (twitchClient && context.msg?.id) {
        await twitchClient.reply(message, context.msg.id, context.broadcasterId);
        return;
    }

    await context.reply(message);
}
