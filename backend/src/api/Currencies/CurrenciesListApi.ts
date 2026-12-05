import BaseApi from "../../abstracts/BaseApi";
import {getCurrencies} from "../../helper/database/CurrencyHelper";

export default class CurrenciesListApi extends BaseApi {
    restEndpoint = "currencies/list";
    restPost = false;
    websocketMethod = "currencies_list";

    async handle(): Promise<any> {
        return {currencies: getCurrencies()};
    }
}
