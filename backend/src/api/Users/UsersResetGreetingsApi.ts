import BaseApi from "../../abstracts/BaseApi";
import {resetGreetings} from "../../helper/database/UserDatabaseHelper";
import {databaseApiError} from "../../helper/database/DatabaseHelper";

export default class UsersResetGreetingsApi extends BaseApi {
    restEndpoint = "users/reset-greetings";
    restPost = true;
    websocketMethod = "users_reset_greetings";

    async handle(): Promise<any> {
        try {
            await resetGreetings();
            return {status: "okay"};
        } catch (error) {
            return databaseApiError(error, "failed to reset greetings");
        }
    }
}
