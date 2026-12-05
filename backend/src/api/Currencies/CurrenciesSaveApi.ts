import BaseApi from "../../abstracts/BaseApi";
import {saveCurrency} from "../../helper/database/CurrencyHelper";
import {databaseApiError} from "../../helper/database/DatabaseHelper";

export default class CurrenciesSaveApi extends BaseApi {
    restEndpoint = "currencies/save";
    restPost = true;
    websocketMethod = "currencies_save";

    async handle(data: any): Promise<any> {
        try {
            return {status: "okay", currency: await saveCurrency(data?.currency ?? data)};
        } catch (error) {
            return databaseApiError(error, "failed to save money system");
        }
    }
}
