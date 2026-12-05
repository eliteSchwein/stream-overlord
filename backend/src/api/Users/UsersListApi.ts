import BaseApi from "../../abstracts/BaseApi";
import {listUsers} from "../../helper/database/UserDatabaseHelper";
import {databaseApiError} from "../../helper/database/DatabaseHelper";

export default class UsersListApi extends BaseApi {
    restEndpoint = "users/list";
    restPost = true;
    websocketMethod = "users_list";

    async handle(data: any): Promise<any> {
        try {
            return await listUsers({
                search: data?.search,
                limit: data?.limit,
                offset: data?.offset,
                sort: data?.sort,
            });
        } catch (error) {
            return databaseApiError(error, "failed to list users");
        }
    }
}
