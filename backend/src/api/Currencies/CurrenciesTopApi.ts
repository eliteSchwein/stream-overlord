import BaseApi from "../../abstracts/BaseApi";
import {findCurrency, getTopBalances} from "../../helper/database/CurrencyHelper";
import {databaseApiError} from "../../helper/database/DatabaseHelper";

export default class CurrenciesTopApi extends BaseApi {
    restEndpoint = "currencies/top";
    restPost = true;
    websocketMethod = "currencies_top";

    async handle(data: any): Promise<any> {
        try {
            const currency = findCurrency(data?.currency);
            if (!currency) return {error: "unknown money system"};

            return {currency: currency.key, top: await getTopBalances(currency, Number(data?.limit) || 10)};
        } catch (error) {
            return databaseApiError(error, "failed to load leaderboard");
        }
    }
}
