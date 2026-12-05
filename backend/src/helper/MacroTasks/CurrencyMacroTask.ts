import BaseMacroTask from "../../abstracts/BaseMacroTask";
import {logRegular, logWarn} from "../LogHelper";
import {isDatabaseReady} from "../database/DatabaseHelper";
import {
    adjustBalance,
    findCurrency,
    getBalance,
    getTopBalances,
    setBalance,
    spendBalance,
    transferBalance,
} from "../database/CurrencyHelper";
import {resolveUser} from "../database/UserDatabaseHelper";
import {runWithoutCurrencyEvents} from "../database/DatabaseEventHelper";

/**
 * channel: currency
 *
 * methods: get, add, remove, set, spend, transfer, top
 *
 * data:
 *   currency         money system key (required)
 *   user             user id, login or @login. Defaults to the triggering user.
 *   to               target user for transfer
 *   amount           whole number
 *   reason           optional, stored in the transaction log
 *   limit            top only, default 10
 *   result_variable  variable that receives the result, default "currency_result"
 *
 * result: { success, reason?, balance, amount, currency, currency_name, user, user_name }
 *   "spend" only removes the amount if the user can afford it, so it can be
 *   combined with a condition task: ${currency_result.success} == true
 */
export default class CurrencyMacroTask extends BaseMacroTask {
    channel = "currency";

    async handle(method: string, data: any = {}, variables: any = {}) {
        // A macro started by a currency event must not start currency events
        // again, otherwise "on change -> add currency" would loop forever.
        if (variables?.currencyEvent === true || variables?.event?.currencyEvent === true) {
            return runWithoutCurrencyEvents(() => this.executeMethod(method, data, variables));
        }

        return this.executeMethod(method, data, variables);
    }

    private async executeMethod(method: string, data: any = {}, variables: any = {}) {
        const resultKey = String(data.result_variable ?? data.resultVariable ?? "currency_result").trim() || "currency_result";
        const setResult = (result: Record<string, any>) => {
            variables[resultKey] = result;
        };

        if (!isDatabaseReady()) {
            logWarn(`currency ${method} skipped: postgres is not connected`);
            setResult({success: false, reason: "database_unavailable", balance: 0});
            return;
        }

        const currency = findCurrency(data.currency);

        if (!currency) {
            logWarn(`currency ${method}: unknown money system "${data.currency ?? ""}"`);
            setResult({success: false, reason: "unknown_currency", balance: 0});
            return;
        }

        if (method === "top") {
            const top = await getTopBalances(currency, Number(data.limit) || 10);
            setResult({success: true, currency: currency.key, currency_name: currency.name, top});
            return;
        }

        const userIdentifier = data.user ?? variables.userId ?? variables.chatterId ?? variables.event?.userId;
        const user = await resolveUser(userIdentifier);

        if (!user) {
            logWarn(`currency ${method}: user "${userIdentifier ?? ""}" not found`);
            setResult({success: false, reason: "user_not_found", balance: 0});
            return;
        }

        const amount = Math.trunc(Number(data.amount ?? 0));
        const reason = String(data.reason ?? `macro ${method}`);
        const base = {
            amount,
            currency: currency.key,
            currency_name: currency.name,
            user: user.id,
            user_name: user.display_name || user.login,
        };

        try {
            switch (method) {
                case "get": {
                    setResult({...base, success: true, balance: await getBalance(user.id, currency)});
                    break;
                }

                case "add":
                case "remove": {
                    if (!Number.isFinite(amount) || amount < 0) {
                        setResult({...base, success: false, reason: "invalid_amount", balance: 0});
                        break;
                    }

                    const delta = method === "add" ? amount : -amount;
                    setResult({...base, ...await adjustBalance(user, currency, delta, reason)});
                    break;
                }

                case "set": {
                    setResult({...base, ...await setBalance(user, currency, amount, reason)});
                    break;
                }

                case "spend": {
                    setResult({...base, ...await spendBalance(user, currency, amount, reason)});
                    break;
                }

                case "transfer": {
                    const target = await resolveUser(data.to);

                    if (!target) {
                        setResult({...base, success: false, reason: "user_not_found", balance: 0});
                        break;
                    }

                    // Macros are set up by the streamer, so they may move even
                    // currencies viewers cannot transfer themselves.
                    const result = await transferBalance(user, target, currency, amount, {ignoreTransferSetting: true});
                    setResult({...base, ...result, to: target.id, to_name: target.display_name || target.login});
                    break;
                }

                default:
                    logWarn(`invalid currency method: ${method}`);
                    return;
            }

            logRegular(`currency ${method} ${currency.key} ${user.login || user.id}: ${JSON.stringify(variables[resultKey])}`);
        } catch (error: any) {
            logWarn(`currency ${method} failed: ${error?.message ?? error}`);
            setResult({...base, success: false, reason: "error", balance: 0});
        }
    }
}
