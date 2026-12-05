import BaseApi from "../../abstracts/BaseApi";
import {updateUser} from "../../helper/database/UserDatabaseHelper";
import {databaseApiError} from "../../helper/database/DatabaseHelper";

export default class UsersUpdateApi extends BaseApi {
    restEndpoint = "users/update";
    restPost = true;
    websocketMethod = "users_update";

    async handle(data: any): Promise<any> {
        try {
            return await updateUser(String(data?.id ?? ""), data);
        } catch (error) {
            return databaseApiError(error, "failed to update user");
        }
    }
}
