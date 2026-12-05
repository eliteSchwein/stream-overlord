import TwitchAuth from "./Auth";
import {getConfig, getPrimaryChannel, loadPrimaryChannel} from "../../helper/ConfigHelper";
import {Bot} from "@twurple/easy-bot";
import buildCommands from "./TwitchCommands";
import {EventSubWsListener} from "@twurple/eventsub-ws";
import {logNotice, logRegular, logSuccess, logWarn} from "../../helper/LogHelper";
import {setManagedConnection} from "../../helper/ConnectionHelper";
import EventSubWorkerBridge from "./eventsub/EventSubWorkerBridge";

// regular EasyBot events
import SubEvent from "./events/SubEvent";
import CommunitySubEvent from "./events/CommunitySubEvent";
import SubGiftEvent from "./events/SubGiftEvent";
import RaidEvent from "./events/RaidEvent";

// EventSub events
import ChannelAdBreakBeginEvent from "./events/event_sub/ChannelAdBreakBeginEvent";
import AnnouncementEvent from "./events/event_sub/AnnouncementEvent";
import ChannelBanEvent from "./events/event_sub/ChannelBanEvent";
import ChannelCharityCampaignProgressEvent from "./events/event_sub/ChannelCharityCampaignProgressEvent";
import ChannelCharityCampaignStartEvent from "./events/event_sub/ChannelCharityCampaignStartEvent";
import ChannelCharityCampaignStopEvent from "./events/event_sub/ChannelCharityCampaignStopEvent";
import ChannelCharityDonationEvent from "./events/event_sub/ChannelCharityDonationEvent";
import ChannelGoalBeginEvent from "./events/event_sub/ChannelGoalBeginEvent";
import ChannelGoalEndEvent from "./events/event_sub/ChannelGoalEndEvent";
import ChannelGoalProgressEvent from "./events/event_sub/ChannelGoalProgressEvent";
import ChannelHypeTrainBeginEvent from "./events/event_sub/ChannelHypeTrainBeginEvent";
import ChannelHypeTrainEndEvent from "./events/event_sub/ChannelHypeTrainEndEvent";
import ChannelHypeTrainProgressEvent from "./events/event_sub/ChannelHypeTrainProgressEvent";
import ChannelModeratorAddEvent from "./events/event_sub/ChannelModeratorAddEvent";
import ChannelModeratorRemoveEvent from "./events/event_sub/ChannelModeratorRemoveEvent";
import ChannelPointEditEvent from "./events/event_sub/ChannelPointEditEvent";
import ChannelPointsEvent from "./events/event_sub/ChannelPointsEvent";
import ChannelSharedChatSession from "./events/event_sub/ChannelSharedChatSession";
import ChannelSharedChatSessionEnd from "./events/event_sub/ChannelSharedChatSessionEnd";
import ChannelUnbanEvent from "./events/event_sub/ChannelUnbanEvent";
import ChannelUpdateEvent from "./events/event_sub/ChannelUpdateEvent";
import ChannelVipAddEvent from "./events/event_sub/ChannelVipAddEvent";
import ChannelVipRemoveEvent from "./events/event_sub/ChannelVipRemoveEvent";
import CheerEvent from "./events/event_sub/CheerEvent";
import FollowEvent from "./events/event_sub/FollowEvent";
import MessageDeleteEvent from "./events/event_sub/MessageDeleteEvent";
import MessageEvent from "./events/event_sub/MessageEvent";
import PollPredictionEvent from "./events/event_sub/PollPredictionEvent";
import PollProgressEvent from "./events/event_sub/PollProgressEvent";
import PredictionLockEvent from "./events/event_sub/PredictionLockEvent";
import PredictionProgressEvent from "./events/event_sub/PredictionProgressEvent";
import ShieldEvent from "./events/event_sub/ShieldEvent";
import StreamOfflineEvent from "./events/event_sub/StreamOfflineEvent";
import StreamOnlineEvent from "./events/event_sub/StreamOnlineEvent";
import UserUpdateEvent from "./events/event_sub/UserUpdateEvent";
import {updateTwitchData} from "../../helper/TwitchDataHelper";
import {clearCommunitySubGiftState} from "../../helper/CommunitySubGiftHelper";
import {setTwitchAuthProfile} from "../../helper/IntegrationsHelper";

type TwitchMessageColor = "blue" | "green" | "orange" | "purple" | "primary";

// Transient network failures (e.g. DNS not ready yet right after boot).
const NETWORK_ERROR_CODES = new Set([
    "EAI_AGAIN",
    "ENOTFOUND",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "UND_ERR_CONNECT_TIMEOUT"
]);
const CONNECT_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000, 60_000];

export default class TwitchClient {
    protected auth: TwitchAuth;
    protected messageAuth?: TwitchAuth;

    protected bot?: Bot;
    protected messageBot?: Bot;

    protected controlAuthUserId?: string;
    protected messageAuthUserId?: string;

    // Main-thread shadow listener: event classes register on it, the real
    // WebSocket runs in the worker owned by eventSubWorker.
    protected eventSub?: EventSubWsListener;
    protected eventSubWorker?: EventSubWorkerBridge;

    private controlAuthProvider?: any;
    private twitchConfig?: any;
    private hypeTrainId?: string;
    private hypeTrainLevel?: number;
    private connectGeneration = 0;
    private connectPromise?: Promise<void>;
    private registeredEventSubs = new WeakSet<object>();
    private registeredBots = new WeakSet<object>();
    private connectRetryTimer?: ReturnType<typeof setTimeout>;
    private connectRetryAttempt = 0;

    private isTwitchNetworkError(error: unknown): boolean {
        const err = error as any;
        const code = err?.cause?.code ?? err?.code;

        // Only the message is logged at boot, so do not rely on the error name.
        return err?.message === "fetch failed" ||
            NETWORK_ERROR_CODES.has(code);
    }

    private warnTwitchNetworkError(context: string, error: unknown): boolean {
        const err = error as any;
        const cause = err?.cause;
        const code = cause?.code ?? err?.code;

        if (this.isTwitchNetworkError(error)) {
            logWarn(`${context}: temporary Twitch network error (${code ?? "fetch failed"})`);
            logWarn(cause?.message ?? err?.message ?? String(error));
            return true;
        }

        return false;
    }

    private async safeRegister(name: string, register: () => Promise<unknown> | unknown) {
        try {
            await register();
        } catch (error) {
            if (!this.warnTwitchNetworkError(`failed to register ${name}`, error)) {
                logWarn(`failed to register ${name}`);
                logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
            }
        }
    }

    private async registerWithConcurrency(
        registrations: ReadonlyArray<readonly [string, () => Promise<unknown> | unknown]>,
        concurrency = 10
    ) {
        let nextIndex = 0;
        const workerCount = Math.max(1, Math.min(concurrency, registrations.length));

        await Promise.all(Array.from({length: workerCount}, async () => {
            while (true) {
                const index = nextIndex++;
                if (index >= registrations.length) {
                    return;
                }

                const [name, register] = registrations[index];
                await this.safeRegister(name, register);
            }
        }));
    }

    // easy-bot's Bot always opens an IRC chat connection in its constructor
    // (chatClientOptions: null does not prevent it). Bots that are only used
    // for `.api` close it immediately; quit() is a manual disconnect, so the
    // chat client does not reconnect.
    private closeUnusedChat(bot: Bot, label: string) {
        try {
            bot.chat.quit();
        } catch (error) {
            logWarn(`failed to close unused ${label} chat connection`);
            logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
        }
    }

    private async loadStoredAuthUserId(auth: TwitchAuth, type: "message" | "control") {
        const token = await auth.getStoredToken(type);

        if (!token?.userId) {
            logWarn(`twitch ${type} auth has no stored user id - please reconnect this auth`);
            return undefined;
        }

        if (type === "message") {
            this.messageAuthUserId = token.userId;
        } else {
            this.controlAuthUserId = token.userId;
        }

        logRegular(
            `twitch ${type} auth connected as ${token.login ?? "-"} ` +
            `(id=${token.userId})`
        );

        return token.userId;
    }

    private getAuthUserId(authName: "message" | "control") {
        return authName === "message"
            ? this.messageAuthUserId
            : this.controlAuthUserId;
    }

    public isOwnAuthUserId(userId: string | undefined | null) {
        const id = String(userId ?? "").trim();
        if (!id) return false;

        return id === this.controlAuthUserId || id === this.messageAuthUserId;
    }

    private async validateAuthConnection(bot: Bot, userId: string | undefined, type: "message" | "control") {
        if (!userId) {
            logWarn(`twitch ${type} auth cannot be validated because user id is missing`);
            return;
        }

        try {
            const user = await bot.api.users.getAuthenticatedUser(userId);
            logSuccess(
                `twitch ${type} auth API connection successful as ` +
                `${user.displayName ?? user.name ?? userId} (id=${userId})`
            );
            setTwitchAuthProfile(type, {
                user_id: userId,
                login: user.name ?? "",
                display_name: user.displayName ?? user.name ?? "",
                profile_image_url: user.profilePictureUrl ?? "",
            });
        } catch (error) {
            logWarn(`twitch ${type} auth API validation failed`);
            logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
            throw error;
        }
    }

    private async tryMessageAuth(config: any) {
        this.messageAuth = new TwitchAuth();

        try {
            const messageAuthProvider = await this.messageAuth.getAuthCode(false, "message" as any);

            if (!messageAuthProvider) {
                logNotice("twitch message auth is not configured - outgoing messages use control auth");
                return;
            }

            // Message auth is deliberately API-only. It exists solely for
            // outgoing chat messages / announcements and must not join chat or
            // own any EventSub subscriptions.
            this.messageBot = new Bot({
                authProvider: messageAuthProvider,
                channels: [],
                chatClientOptions: null,
            });
            this.closeUnusedChat(this.messageBot, "message bot");

            const messageAuthUserId = await this.loadStoredAuthUserId(this.messageAuth, "message");
            await this.validateAuthConnection(this.messageBot, messageAuthUserId, "message");

            logSuccess("twitch message auth is ready for outgoing messages / announcements");
        } catch (error) {
            this.messageBot = undefined;

            if (!this.warnTwitchNetworkError("failed to initialize twitch message auth", error)) {
                logWarn("failed to initialize twitch message auth - outgoing messages use control auth");
                logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
            }
        }
    }

    private getOutgoingBots(account: "message" | "control" = "message") {
        const bots = account === "control"
            ? [
                {name: "control" as const, bot: this.bot},
            ]
            : [
                {name: "message" as const, bot: this.messageBot},
                {name: "control" as const, bot: this.bot},
            ];

        return bots.filter(entry => !!entry.bot) as {name: "message" | "control"; bot: Bot}[];
    }

    private normalizeOutgoingAccount(account?: string): "message" | "control" {
        const normalized = String(account ?? "").trim().toLowerCase();

        // "streamer" remains a backwards-compatible alias for control auth.
        if (normalized === "streamer" || normalized === "control") {
            return "control";
        }

        return "message";
    }

    private async withMessageFallback(
        actionName: string,
        action: (bot: Bot, authName: "message" | "control") => Promise<void>,
        account?: string
    ) {
        const preferredAccount = this.normalizeOutgoingAccount(account);
        const bots = this.getOutgoingBots(preferredAccount);

        if (!bots.length) {
            logWarn(`twitch ${actionName} skipped: ${preferredAccount} auth is not connected`);
            return;
        }

        let lastError: unknown = null;

        for (const entry of bots) {
            try {
                await action(entry.bot, entry.name);

                if (entry.name === "message") {
                    logRegular(`twitch ${actionName} sent via message auth`);
                }

                return;
            } catch (error) {
                lastError = error;

                if (entry.name === "message") {
                    logWarn(`twitch ${actionName} via message auth failed - fallback to control auth`);
                    logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
                    continue;
                }

                if (!this.warnTwitchNetworkError(`twitch ${actionName} failed`, error)) {
                    logWarn(`twitch ${actionName} failed:`);
                    logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
                }
            }
        }

        if (lastError) {
            logWarn(`twitch ${actionName} failed on all auth providers`);
        }
    }


    private async waitForControlChatConnection(timeoutMs = 30_000): Promise<boolean> {
        if (!this.bot) return false;

        const chat = (this.bot as any).chat;

        const isConnected = typeof chat?.isConnected === "function"
            ? chat.isConnected()
            : chat?.isConnected;

        if (isConnected === true) {
            return true;
        }

        return new Promise(resolve => {
            let finished = false;
            let timeout: ReturnType<typeof setTimeout>;

            const finish = (connected: boolean) => {
                if (finished) return;

                finished = true;
                clearTimeout(timeout);
                resolve(connected);
            };

            timeout = setTimeout(() => finish(false), timeoutMs);

            this.bot?.onConnect(() => finish(true));

            if (typeof chat?.onConnect === "function") {
                chat.onConnect(() => finish(true));
            }

            if (typeof chat?.onDisconnect === "function") {
                chat.onDisconnect((_manually: boolean, reason?: Error) => {
                    if (reason) {
                        logWarn(`twitch chat disconnected while connecting: ${reason.message}`);
                    }
                });
            }
        });
    }

    protected async isAffiliateOrPartner(): Promise<boolean> {
        const primaryChannel = getPrimaryChannel();

        try {
            const user = await this.bot?.api.users.getUserById(primaryChannel.id);

            if (!user) {
                logWarn(`could not load twitch user for primary channel id=${primaryChannel.id}`);
                return false;
            }

            const broadcasterType = String(user.broadcasterType ?? "").toLowerCase();

            logRegular(
                `twitch broadcaster type for ${primaryChannel.name ?? primaryChannel.id}: ${
                    broadcasterType || "(none)"
                }`
            );

            return broadcasterType === "affiliate" || broadcasterType === "partner";
        } catch (error) {
            if (!this.warnTwitchNetworkError("failed to check affiliate/partner status", error)) {
                logWarn("failed to check affiliate/partner status");
                logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
            }

            return false;
        }
    }

    public async connect() {
        if (this.connectPromise) {
            logRegular("twitch connect already in progress - joining existing attempt");
            return this.connectPromise;
        }

        const connectPromise = this.connectInternal();
        this.connectPromise = connectPromise;

        try {
            await connectPromise;
        } finally {
            if (this.connectPromise === connectPromise) {
                this.connectPromise = undefined;
            }
        }
    }

    private async disconnectCurrentClients() {
        // Stop EventSub first. Its subscriptions belong to the WebSocket session and
        // Twitch disables them when the session disconnects. Awaiting the stop also
        // prevents a replacement connection from racing the old socket teardown.
        const eventSubWorker = this.eventSubWorker;
        this.eventSubWorker = undefined;
        this.eventSub = undefined;

        if (eventSubWorker) {
            logRegular("disconnect eventsub");

            try {
                await eventSubWorker.stop();
            } catch (error) {
                logWarn("failed to disconnect eventsub cleanly");
                logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
            }
        }

        const bot = this.bot;
        this.bot = undefined;

        if (bot?.chat) {
            logRegular("disconnect twitch");

            try {
                await Promise.resolve(bot.chat.quit());
            } catch (error) {
                logWarn("failed to disconnect twitch chat cleanly");
                logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
            }
        }

        const messageBot = this.messageBot;
        this.messageBot = undefined;

        if (messageBot?.chat) {
            logRegular("disconnect twitch message bot");

            try {
                await Promise.resolve(messageBot.chat.quit());
            } catch (error) {
                logWarn("failed to disconnect twitch message chat cleanly");
                logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
            }
        }
    }

    private scheduleConnectRetry(generation: number, error: unknown) {
        const delayMs = CONNECT_RETRY_DELAYS_MS[Math.min(this.connectRetryAttempt, CONNECT_RETRY_DELAYS_MS.length - 1)];
        this.connectRetryAttempt++;

        this.warnTwitchNetworkError("twitch control auth failed", error);
        logWarn(`twitch connect retry ${this.connectRetryAttempt} in ${delayMs / 1000}s`);
        setManagedConnection("twitch", {
            enabled: true,
            state: "connecting",
            connected: false,
            message: `network unavailable - retrying in ${delayMs / 1000}s`
        });

        this.connectRetryTimer = setTimeout(() => {
            this.connectRetryTimer = undefined;
            // A manual connect in between supersedes this retry.
            if (generation !== this.connectGeneration) return;

            void this.connect().catch(retryError => {
                logWarn("twitch connect retry failed");
                logWarn((retryError as Error)?.message ?? String(retryError));
            });
        }, delayMs);
    }

    private async connectInternal() {
        const generation = ++this.connectGeneration;

        if (this.connectRetryTimer) {
            clearTimeout(this.connectRetryTimer);
            this.connectRetryTimer = undefined;
        }
        clearCommunitySubGiftState();

        await this.disconnectCurrentClients();

        this.controlAuthUserId = undefined;
        this.messageAuthUserId = undefined;

        logRegular("connect twitch");
        setManagedConnection("twitch", {
            enabled: true,
            state: "connecting",
            connected: false,
            message: "connecting"
        });

        this.auth = new TwitchAuth();

        const config = getConfig(/twitch/g)[0];
        const authRequired = config?.auth_required === true || config?.authRequired === true;

        let authProvider: Awaited<ReturnType<TwitchAuth["getAuthCode"]>>;

        try {
            authProvider = await this.auth.getAuthCode(authRequired, "control" as any);
        } catch (error) {
            if (generation !== this.connectGeneration) return;

            // At boot the network/DNS is often not up yet, so the token refresh
            // fails with "fetch failed" / EAI_AGAIN. That is not an auth problem -
            // retry with backoff instead of asking for re-authentication.
            if (this.isTwitchNetworkError(error)) {
                this.scheduleConnectRetry(generation, error);
                return;
            }

            // e.g. "Invalid refresh token" - the stored token was revoked or
            // expired. Don't crash the app; the user has to re-authenticate.
            setManagedConnection("twitch", {
                enabled: false,
                state: "auth_required",
                connected: false,
                message: `Twitch control auth failed: ${(error as Error)?.message ?? error}`
            });
            logWarn("twitch client skipped because control auth failed - please re-authenticate twitch");
            logWarn((error as Error)?.message ?? String(error));
            return;
        }

        if (generation !== this.connectGeneration) {
            logRegular(`discard stale twitch connect generation ${generation}`);
            return;
        }

        this.connectRetryAttempt = 0;
        this.twitchConfig = config;
        this.controlAuthProvider = authProvider;

        if (!authProvider) {
            setManagedConnection("twitch", {
                enabled: false,
                state: "auth_required",
                connected: false,
                message: "Twitch control auth is not configured"
            });
            logWarn("twitch client skipped because control auth is not configured");
            return;
        }

        // Only used for `.api` inside the command handlers.
        const tempBot = new Bot({
            authProvider,
            channels: config.channels
        });
        this.closeUnusedChat(tempBot, "command api bot");

        const commands = buildCommands(tempBot, this);

        this.bot = new Bot({
            authProvider,
            channels: config.channels,
            chatClientOptions: null,
            commands
        });

        const bot = this.bot;

        // Chat is deliberately non-blocking. API/EventSub setup can complete
        // independently and the managed connection state is updated later.
        const chatConnectionPromise = this.waitForControlChatConnection();
        // Chat can connect before the API/EventSub setup below finishes; the
        // final "api_ready" status must not overwrite "connected" then.
        let chatConnectedEarly = false;

        void chatConnectionPromise.then(chatConnected => {
            if (generation !== this.connectGeneration || this.bot !== bot) {
                return;
            }

            if (chatConnected) {
                chatConnectedEarly = true;
                setManagedConnection("twitch", {
                    enabled: true,
                    state: "connected",
                    connected: true,
                    message: "connected"
                });
                logSuccess("twitch chat connected");
                return;
            }

            logWarn("twitch chat connection timed out after 30000 ms");
            setManagedConnection("twitch", {
                enabled: true,
                state: "chat_timeout",
                connected: false,
                message: "Twitch API/EventSub is ready, but chat did not connect yet"
            });
        });

        // These do not depend on Twitch chat and can happen concurrently.
        const controlAuthUserPromise = this.loadStoredAuthUserId(this.auth, "control").then(async userId => {
            await this.validateAuthConnection(bot, userId, "control");
            return userId;
        });
        const messageAuthPromise = this.tryMessageAuth(config);
        const primaryChannelPromise = loadPrimaryChannel(this);

        // Event registration needs getPrimaryChannel(), so only that lookup
        // must complete before EventSub registration begins.
        await primaryChannelPromise;

        if (generation !== this.connectGeneration || this.bot !== bot) {
            logRegular(`discard stale twitch connect generation ${generation} before EventSub setup`);
            return;
        }

        logRegular("connect eventsub");

        // The EventSub WebSocket and subscription setup run in a worker thread.
        // `eventSub` is the main-thread shadow listener that the event classes
        // register on; notifications are dispatched back to it.
        const eventSubWorker = new EventSubWorkerBridge(bot.api, authProvider);
        const eventSub = eventSubWorker.listener;
        this.eventSubWorker = eventSubWorker;
        this.eventSub = eventSub;

        // Observe the control-auth EventSub socket lifecycle. We intentionally
        // do NOT recreate subscriptions from these callbacks: Twurple owns the
        // reconnect lifecycle for subscription objects already attached to this
        // listener.
        eventSub.on(eventSub.onUserSocketConnect, (userId: string) => {
            if (generation !== this.connectGeneration || this.eventSub !== eventSub) {
                return;
            }

            const socketCount = eventSubWorker.getSocketStates().size;
            logSuccess(`twitch eventsub socket connected (user=${userId}, sockets=${socketCount})`);

            if (socketCount > 1) {
                logWarn(`twitch eventsub has ${socketCount} websocket connections; expected 1 for a single control auth user`);
            }
        });

        eventSub.on(eventSub.onUserSocketDisconnect, (userId: string, error: Error) => {
            if (generation !== this.connectGeneration || this.eventSub !== eventSub) {
                return;
            }

            logWarn(
                `twitch eventsub socket disconnected (user=${userId}): ` +
                `${error?.message ?? String(error ?? "unknown error")}`
            );
        });

        eventSub.on(eventSub.onSubscriptionCreateFailure, (subscription: any, error: Error) => {
            if (generation !== this.connectGeneration || this.eventSub !== eventSub) {
                return;
            }

            logWarn(
                `twitch eventsub subscription create failed ` +
                `(${subscription?.type ?? subscription?.id ?? "unknown"}): ` +
                `${error?.message ?? String(error)}`
            );
        });

        let eventSubSuccessCount = 0;
        eventSub.on(eventSub.onSubscriptionCreateSuccess, (subscription: any) => {
            if (generation !== this.connectGeneration || this.eventSub !== eventSub) {
                return;
            }

            eventSubSuccessCount++;
            const socketCount = eventSubWorker.getSocketStates().size;
            logRegular(
                `twitch eventsub subscription active #${eventSubSuccessCount}: ` +
                `${subscription?.type ?? subscription?.id ?? "unknown"} (sockets=${socketCount})`
            );
        });

        // Register every control-auth subscription while the listener is still
        // inactive. Twurple explicitly supports this: start() gathers the users
        // from the already-created subscription objects, creates one socket per
        // auth user and only submits them after that socket has a valid session.
        // This avoids hammering socket.start() while the first WS handshake is
        // still in progress.
        void (async () => {
            await controlAuthUserPromise;

            if (generation !== this.connectGeneration || this.bot !== bot || this.eventSub !== eventSub) {
                return;
            }

            await this.registerEvents(bot, eventSub);

            if (generation !== this.connectGeneration || this.bot !== bot || this.eventSub !== eventSub) {
                return;
            }

            const registeredSubscriptions = [...(((eventSub as any)?._subscriptions?.values?.() ?? []) as Iterable<any>)];
            const eventSubAuthUsers = [...new Set(
                registeredSubscriptions
                    .map((subscription: any) => String(subscription?.authUserId ?? "").trim())
                    .filter(Boolean)
            )];

            logRegular(
                `twitch eventsub prepared ${registeredSubscriptions.length} subscriptions for ` +
                `${eventSubAuthUsers.length} auth user(s): ${eventSubAuthUsers.join(", ") || "none"}`
            );

            if (eventSubAuthUsers.length !== 1) {
                logWarn(
                    `twitch eventsub expected exactly one control auth user, but found ` +
                    `${eventSubAuthUsers.length}: ${eventSubAuthUsers.join(", ") || "none"}`
                );
            }

            try {
                eventSubWorker.start();
                logRegular("twitch eventsub listener started (worker thread)");
            } catch (error) {
                if (!this.warnTwitchNetworkError("failed to start eventsub", error)) {
                    logWarn("failed to start eventsub");
                    logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
                }
                return;
            }

            // Twitch data refresh is independent from EventSub registration and
            // may run after the listener has been started.
            void updateTwitchData(bot).catch(error => {
                if (!this.warnTwitchNetworkError("failed to update twitch data", error)) {
                    logWarn("failed to update twitch data");
                    logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
                }
            });
        })().catch(error => {
            if (!this.warnTwitchNetworkError("twitch eventsub background initialization failed", error)) {
                logWarn("twitch eventsub background initialization failed");
                logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
            }
        });

        // Message auth is optional and must not hold the main Twitch startup
        // hostage. It continues in parallel if it is still initializing.
        void messageAuthPromise.catch(error => {
            if (!this.warnTwitchNetworkError("twitch message auth initialization failed", error)) {
                logWarn("twitch message auth initialization failed");
                logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
            }
        });

        if (generation !== this.connectGeneration || this.bot !== bot) {
            return;
        }

        if (chatConnectedEarly) {
            logSuccess("twitch api/eventsub is ready");
            return;
        }

        setManagedConnection("twitch", {
            enabled: true,
            state: "api_ready",
            connected: false,
            message: "Twitch API/EventSub is ready, waiting for chat"
        });

        logSuccess("twitch api/eventsub is ready");
    }

    private registerBotEvents(bot: Bot) {
        if (this.registeredBots.has(bot as object)) {
            logNotice("skipping duplicate Twitch bot event registration");
            return;
        }

        this.registeredBots.add(bot as object);
        new SubEvent(bot, this).register();
        new CommunitySubEvent(bot, this).register();
        new SubGiftEvent(bot, this).register();
        new RaidEvent(bot, this).register();
    }

    public async registerEvents(bot: Bot = this.bot as Bot, eventSub: EventSubWsListener = this.eventSub as EventSubWsListener) {
        if (!bot || !eventSub) {
            logWarn("cannot register Twitch events without an active Twitch connection");
            return;
        }

        if (this.registeredEventSubs.has(eventSub as object)) {
            logNotice("skipping duplicate Twitch EventSub registration on the same listener");
            return;
        }

        this.registeredEventSubs.add(eventSub as object);
        this.registerBotEvents(bot);

        const affiliateOrPartnerPromise = this.isAffiliateOrPartner();

        const regularEventRegistrations = [
            ["follow event", () => new FollowEvent(eventSub, bot).register()],
            ["channel update event", () => new ChannelUpdateEvent(eventSub, bot).register()],
            ["user update event", () => new UserUpdateEvent(eventSub, bot).register()],
            ["stream online event", () => new StreamOnlineEvent(eventSub, bot).register()],
            ["stream offline event", () => new StreamOfflineEvent(eventSub, bot).register()],
            ["shield event", () => new ShieldEvent(eventSub, bot).register()],
            ["message event", () => new MessageEvent(eventSub, bot, this).register()],
            ["announcement event", () => new AnnouncementEvent(eventSub, bot, this).register()],
            ["message delete event", () => new MessageDeleteEvent(eventSub, bot, this).register()],
            ["channel ban event", () => new ChannelBanEvent(eventSub, bot).register()],
            ["channel unban event", () => new ChannelUnbanEvent(eventSub, bot).register()],
            ["channel moderator add event", () => new ChannelModeratorAddEvent(eventSub, bot).register()],
            ["channel moderator remove event", () => new ChannelModeratorRemoveEvent(eventSub, bot).register()],
            ["channel vip add event", () => new ChannelVipAddEvent(eventSub, bot).register()],
            ["channel vip remove event", () => new ChannelVipRemoveEvent(eventSub, bot).register()],
            ["shared chat session event", () => new ChannelSharedChatSession(eventSub, bot).register()],
            ["shared chat session end event", () => new ChannelSharedChatSessionEnd(eventSub, bot).register()],
        ] as const;

        await this.registerWithConcurrency(regularEventRegistrations, 10);

        const affiliateOrPartner = await affiliateOrPartnerPromise;

        if (!affiliateOrPartner) {
            logNotice("primary channel is not affiliate/partner - skipping monetization-related Twitch features");
            logNotice("Skipped: Channel Points, reward updates, Bits cheers, polls/predictions, hype trains, goals, ads and charity EventSub");
            return;
        }

        const monetizationEventRegistrations = [
            ["channel ad break begin event", () => new ChannelAdBreakBeginEvent(eventSub, bot).register()],
            ["channel points event", () => new ChannelPointsEvent(eventSub, bot).register()],
            ["channel point edit event", () => new ChannelPointEditEvent(eventSub, bot).register()],
            ["bits event", () => new CheerEvent(eventSub, bot).register()],
            ["poll prediction event", () => new PollPredictionEvent(eventSub, bot).register()],
            ["poll progress event", () => new PollProgressEvent(eventSub, bot).register()],
            ["prediction lock event", () => new PredictionLockEvent(eventSub, bot).register()],
            ["prediction progress event", () => new PredictionProgressEvent(eventSub, bot).register()],
            ["channel hype train begin event", () => new ChannelHypeTrainBeginEvent(eventSub, bot, this).register()],
            ["channel hype train progress event", () => new ChannelHypeTrainProgressEvent(eventSub, bot, this).register()],
            ["channel hype train end event", () => new ChannelHypeTrainEndEvent(eventSub, bot, this).register()],
            ["channel goal begin event", () => new ChannelGoalBeginEvent(eventSub, bot).register()],
            ["channel goal progress event", () => new ChannelGoalProgressEvent(eventSub, bot).register()],
            ["channel goal end event", () => new ChannelGoalEndEvent(eventSub, bot).register()],
            ["channel charity campaign start event", () => new ChannelCharityCampaignStartEvent(eventSub, bot).register()],
            ["channel charity campaign progress event", () => new ChannelCharityCampaignProgressEvent(eventSub, bot).register()],
            ["channel charity campaign stop event", () => new ChannelCharityCampaignStopEvent(eventSub, bot).register()],
            ["channel charity donation event", () => new ChannelCharityDonationEvent(eventSub, bot).register()],
        ] as const;

        await this.registerWithConcurrency(monetizationEventRegistrations, 10);
    }


    public getEventSubDiagnostics() {
        const listener: any = this.eventSub as any;
        const sockets = this.eventSubWorker?.getSocketStates() ?? new Map();
        const subscriptions = listener?._subscriptions?.values
            ? [...listener._subscriptions.values()]
            : [];

        const subscriptionsByUser: Record<string, number> = {};
        for (const subscription of subscriptions) {
            const authUserId = String(subscription?.authUserId ?? "unknown");
            subscriptionsByUser[authUserId] = (subscriptionsByUser[authUserId] ?? 0) + 1;
        }

        const socketDetails = [...sockets.entries()].map(([userId, socket]) => ({
            user_id: userId,
            connected: socket.connected,
            ready_to_subscribe: socket.readyToSubscribe,
            subscriptions: subscriptionsByUser[userId] ?? 0,
        }));

        return {
            listener_active: Boolean(this.eventSubWorker?.isActive),
            websocket_connections: sockets.size,
            subscriptions: subscriptions.length,
            auth_users: Object.keys(subscriptionsByUser),
            sockets: socketDetails,
        };
    }

    public logEventSubDiagnostics() {
        const status = this.getEventSubDiagnostics();
        logRegular(
            `twitch eventsub status: active=${status.listener_active} ` +
            `websockets=${status.websocket_connections} subscriptions=${status.subscriptions} ` +
            `auth_users=${status.auth_users.join(",") || "none"}`
        );

        for (const socket of status.sockets) {
            logRegular(
                `twitch eventsub socket: user=${socket.user_id} connected=${socket.connected} ` +
                `ready=${socket.ready_to_subscribe} subscriptions=${socket.subscriptions}`
            );
        }

        return status;
    }

    public async reloadCommands() {
        logRegular("reload twitch command section");
        clearCommunitySubGiftState();

        if (!this.bot || !this.controlAuthProvider || !this.twitchConfig) {
            logNotice("cannot reload twitch commands without an active control bot");
            return;
        }

        const previousBot = this.bot;
        const commands = buildCommands(previousBot, this);

        const nextBot = new Bot({
            authProvider: this.controlAuthProvider,
            channels: this.twitchConfig.channels,
            chatClientOptions: null,
            commands,
        });

        this.bot = nextBot;
        this.registerBotEvents(nextBot);

        const connected = await this.waitForControlChatConnection(10_000);

        if (!connected) {
            logWarn("replacement twitch command bot failed to connect - keeping previous bot");

            try {
                nextBot.chat?.quit();
            } catch {
                // Ignore cleanup failure.
            }

            this.bot = previousBot;
            throw new Error("replacement twitch command bot failed to connect");
        }

        try {
            previousBot.chat?.quit();
        } catch (error) {
            logWarn("failed to disconnect previous twitch command bot");
            logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
        }

        logRegular("twitch command section reloaded");
    }

    public getBot() {
        return this.bot;
    }

    public getMessageBot() {
        return this.messageBot;
    }

    public getEventSub() {
        return this.eventSub;
    }

    public getHypeTrainId(): string | undefined {
        return this.hypeTrainId;
    }

    public getHypeTrainLevel(id?: string): number | undefined {
        if (id && this.hypeTrainId && id !== this.hypeTrainId) {
            return undefined;
        }

        return this.hypeTrainLevel;
    }

    public setHypeTrainLevel(level: number | undefined, id?: string) {
        if (id) {
            this.hypeTrainId = id;
        }

        this.hypeTrainLevel = level;
    }

    public resetHypeTrainLevel(level: number | undefined = undefined, id?: string) {
        this.hypeTrainId = id;
        this.hypeTrainLevel = level;
    }

    public async announce(
        message: string,
        color: TwitchMessageColor = "primary",
        account?: string
    ) {
        const primaryChannel = getPrimaryChannel();

        await this.withMessageFallback("announce", async (bot) => {
            await bot.api.chat.sendAnnouncement(primaryChannel.id, {
                message,
                // @ts-ignore
                color,
            });
        }, account);
    }

    public async sendMessage(message: string, channelId?: string, account?: string) {
        const primaryChannel = getPrimaryChannel();

        const requestedChannelId =
            String(channelId ?? "").trim();

        const broadcasterId =
            requestedChannelId
            || String(primaryChannel?.id ?? "").trim();

        if (!broadcasterId) {
            logWarn(
                "twitch send message skipped: primary broadcaster id is missing"
            );
            return;
        }

        await this.withMessageFallback("send message", async (bot, authName) => {
            const senderId = this.getAuthUserId(authName);
            if (!senderId) throw new Error(`missing ${authName} auth user id`);

            await bot.api.chat.sendChatMessageAsApp(
                senderId,
                broadcasterId,
                message
            );
        }, account);
    }

    public async reply(message: string, replyParentMessageId: string, channelId?: string) {
        const primaryChannel = getPrimaryChannel();

        const broadcasterId =
            String(channelId ?? "").trim()
            || String(primaryChannel?.id ?? "").trim();

        if (!broadcasterId) {
            logWarn(
                "twitch reply skipped: primary broadcaster id is missing"
            );
            return;
        }

        await this.withMessageFallback("reply", async (bot, authName) => {
            const senderId = this.getAuthUserId(authName);
            if (!senderId) throw new Error(`missing ${authName} auth user id`);

            await bot.api.chat.sendChatMessageAsApp(senderId, broadcasterId, message, {
                replyParentMessageId,
            });
        });
    }

    public async sendDm(user: string, message: string, account?: string) {
        const userInput = String(user ?? "").trim().replace(/^@/, "");

        if (!userInput) {
            logWarn("twitch send dm skipped: user is empty");
            return;
        }

        const preferredAccount = this.normalizeOutgoingAccount(account);
        const lookupBot = this.getOutgoingBots(preferredAccount)[0]?.bot;

        if (!lookupBot) {
            logWarn("twitch send dm skipped: twitch is not connected");
            return;
        }

        try {
            const twitchUser = /^\d+$/.test(userInput)
                ? await lookupBot.api.users.getUserById(userInput)
                : await lookupBot.api.users.getUserByName(userInput);

            if (!twitchUser) {
                logWarn(`twitch send dm skipped: user not found (${userInput})`);
                return;
            }

            await this.withMessageFallback("send dm", async (bot, authName) => {
                const senderId = this.getAuthUserId(authName);
                if (!senderId) throw new Error(`missing ${authName} auth user id`);

                await bot.api.whispers.sendWhisper(senderId, twitchUser.id, message);
            }, account);
        } catch (error) {
            if (!this.warnTwitchNetworkError("twitch send dm user lookup failed", error)) {
                logWarn(`twitch send dm user lookup failed for ${userInput}`);
                logWarn(JSON.stringify(error, Object.getOwnPropertyNames(error)));
            }
        }
    }
}