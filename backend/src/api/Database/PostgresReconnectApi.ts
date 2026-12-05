import BaseApi from "../../abstracts/BaseApi";
import {getIntegrationsSafe} from "../../helper/IntegrationsHelper";
import {connectDatabase} from "../../helper/database/DatabaseHelper";

export default class PostgresReconnectApi extends BaseApi {
    restEndpoint = "integrations/postgres/reconnect";
    restPost = true;
    websocketMethod = "integrations_postgres_reconnect";

    async handle(): Promise<any> {
        await connectDatabase();
        return {status: "okay", postgres: getIntegrationsSafe().postgres};
    }
}
