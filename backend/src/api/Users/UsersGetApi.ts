import BaseApi from "../../abstracts/BaseApi";
import {getUserDetail, upsertUser} from "../../helper/database/UserDatabaseHelper";
import {databaseApiError} from "../../helper/database/DatabaseHelper";

/**
 * {id} -> user detail, or {error: "user not found"}.
 * With {create: true, login, display_name} a missing user is added first
 * (used when the admin edits someone that never chatted).
 */
export default class UsersGetApi extends BaseApi {
    restEndpoint = "users/get";
    restPost = true;
    websocketMethod = "users_get";

    async handle(data: any): Promise<any> {
        try {
            const id = String(data?.id ?? "").trim();
            if (!id) return {error: "user id is required"};

            if (data?.create) {
                await upsertUser({id, login: data?.login, display_name: data?.display_name}, undefined, "admin");
            }

            const detail = await getUserDetail(id);
            return detail ?? {error: "user not found"};
        } catch (error) {
            return databaseApiError(error, "failed to load user");
        }
    }
}
