import BaseCommand from "./BaseCommand";
import {Bot, BotCommandContext} from "@twurple/easy-bot";
import type TwitchClient from "../Client";
import {translate} from "../../../helper/LocaleHelper";
import {isDatabaseReady} from "../../../helper/database/DatabaseHelper";
import {findCurrency, getBalance, transferBalance, type Currency} from "../../../helper/database/CurrencyHelper";
import {resolveUser, upsertUser} from "../../../helper/database/UserDatabaseHelper";

const TRANSFER_KEYWORDS = new Set(["give", "send", "pay", "gib", "schenken"]);

/**
 * One command per money system, e.g. "!coins":
 *   !coins                   own balance
 *   !coins @user             balance of another user
 *   !coins give @user 100    transfer
 */
export default class CurrencyCommand extends BaseCommand {
    private readonly currencyId: number;

    globalCooldown = 0;
    userCooldown = 3;

    public constructor(bot: Bot, twitchClient: TwitchClient | undefined, currency: Currency) {
        super(bot, twitchClient);
        this.command = currency.command as string;
        this.currencyId = currency.id;
    }

    async handle(_params: any, context: BotCommandContext, raw: string[] = []) {
        // Read fresh so renames / disabling apply without a command reload.
        const currency = findCurrency(this.currencyId);

        if (!isDatabaseReady() || !currency?.enabled) {
            await this.reply(context, translate("currency.unavailable"));
            return;
        }

        const self = {id: context.userId, login: context.userName, display_name: context.userDisplayName};
        const [first, ...rest] = raw;

        if (first && TRANSFER_KEYWORDS.has(first.toLowerCase())) {
            await this.handleTransfer(context, currency, self, rest);
            return;
        }

        if (first) {
            const target = await resolveUser(first);

            if (!target) {
                await this.reply(context, translate("currency.user_not_found", {user: first.replace(/^@/, "")}));
                return;
            }

            await this.reply(context, translate("currency.balance_other", {
                user: target.display_name || target.login,
                balance: await getBalance(target.id, currency),
                currency: currency.name,
            }));
            return;
        }

        await upsertUser(self);
        await this.reply(context, translate("currency.balance_self", {
            user: self.display_name,
            balance: await getBalance(self.id, currency),
            currency: currency.name,
        }));
    }

    private async handleTransfer(context: BotCommandContext, currency: Currency, self: any, args: string[]) {
        const [targetName, amountText] = args;
        const amount = Number(amountText);

        if (!targetName || !amountText) {
            await this.reply(context, translate("currency.transfer_usage", {command: this.command}));
            return;
        }

        if (!Number.isInteger(amount) || amount <= 0) {
            await this.reply(context, translate("currency.invalid_amount"));
            return;
        }

        const target = await resolveUser(targetName);

        if (!target) {
            await this.reply(context, translate("currency.user_not_found", {user: targetName.replace(/^@/, "")}));
            return;
        }

        const result = await transferBalance(self, target, currency, amount);
        const variables = {
            user: self.display_name,
            target: target.display_name || target.login,
            amount,
            balance: result.balance,
            currency: currency.name,
        };

        switch (result.reason) {
            case undefined:
                await this.reply(context, translate("currency.transfer_success", variables));
                return;
            case "insufficient_funds":
                await this.reply(context, translate("currency.insufficient_funds", variables));
                return;
            case "transfer_disabled":
                await this.reply(context, translate("currency.transfer_disabled", variables));
                return;
            case "same_user":
                await this.reply(context, translate("currency.transfer_self", variables));
                return;
            default:
                await this.reply(context, translate("currency.invalid_amount", variables));
        }
    }
}
