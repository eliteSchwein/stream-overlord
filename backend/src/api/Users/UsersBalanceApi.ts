import BaseApi from "../../abstracts/BaseApi";
import {adjustBalance, findCurrency, setBalance} from "../../helper/database/CurrencyHelper";
import {getUserDetail} from "../../helper/database/UserDatabaseHelper";
import {databaseApiError} from "../../helper/database/DatabaseHelper";

/** Admin balance change: {id, currency, method: add|remove|set, amount} */
export default class UsersBalanceApi extends BaseApi {
    restEndpoint = "users/balance";
    restPost = true;
    websocketMethod = "users_balance";

    async handle(data: any): Promise<any> {
        try {
            const currency = findCurrency(data?.currency);
            if (!currency) return {error: "unknown money system"};

            const detail = await getUserDetail(String(data?.id ?? ""));
            if (!detail) return {error: "user not found"};

            const amount = Math.trunc(Number(data?.amount));
            if (!Number.isFinite(amount) || amount < 0) return {error: "amount must be a positive number"};

            const user = {id: detail.user.id, login: detail.user.login, display_name: detail.user.display_name};

            switch (data?.method) {
                case "add":
                    await adjustBalance(user, currency, amount, "admin panel");
                    break;
                case "remove":
                    await adjustBalance(user, currency, -amount, "admin panel");
                    break;
                case "set":
                    await setBalance(user, currency, amount, "admin panel");
                    break;
                default:
                    return {error: "method must be add, remove or set"};
            }

            return await getUserDetail(user.id);
        } catch (error) {
            return databaseApiError(error, "failed to change balance");
        }
    }
}
