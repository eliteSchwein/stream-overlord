import BaseApi from "../../abstracts/BaseApi";
import {getTwitchUserInfo} from "../../helper/TwitchUserInfoHelper";

export default class UserInfoApi extends BaseApi {
    restEndpoint = "twitch/user";
    restPost = true;
    websocketMethod = "twitch_user_info";

    async handle(data: any): Promise<any> {
        const user = String(
            data?.user
            ?? data?.login
            ?? data?.id
            ?? "",
        );

        if (!user) {
            return {
                error: "missing user",
                message: "missing user",
            };
        }

        try {
            const result =
                await getTwitchUserInfo(user);

            if (!result) {
                return {
                    error: "user not found",
                    message: "user not found",
                };
            }

            return result;
        } catch (error: any) {
            // `error` carries the text too: clients show `error`, so `true`
            // would end up as a literal "true" message.
            const message = error?.message ?? "twitch user lookup failed";
            return {error: message, message};
        }
    }
}
