import BaseApi from "../../abstracts/BaseApi";
import {deleteUser} from "../../helper/database/UserDatabaseHelper";
import {databaseApiError} from "../../helper/database/DatabaseHelper";

export default class UsersDeleteApi extends BaseApi {
    restEndpoint = "users/delete";
    restPost = true;
    websocketMethod = "users_delete";

    async handle(data: any): Promise<any> {
        try {
            await deleteUser(String(data?.id ?? ""));
            return {status: "okay"};
        } catch (error) {
            return databaseApiError(error, "failed to delete user");
        }
    }
}
