import BaseApi from "../../abstracts/BaseApi";
import {deleteCurrency} from "../../helper/database/CurrencyHelper";
import {databaseApiError} from "../../helper/database/DatabaseHelper";

export default class CurrenciesDeleteApi extends BaseApi {
    restEndpoint = "currencies/delete";
    restPost = true;
    websocketMethod = "currencies_delete";

    async handle(data: any): Promise<any> {
        try {
            await deleteCurrency(Number(data?.id));
            return {status: "okay"};
        } catch (error) {
            return databaseApiError(error, "failed to delete money system");
        }
    }
}
