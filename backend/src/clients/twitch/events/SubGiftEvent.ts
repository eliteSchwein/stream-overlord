import BaseEvent from "./BaseEvent";
import {SubGiftEvent as EasyEvent} from "@twurple/easy-bot";
import {WAIT_FOREVER, waitUntil} from "async-wait-until";
import {isEventQueried} from "../helper/CooldownHelper";
import {logRegular, logWarn} from "../../../helper/LogHelper";
import isShieldActive from "../../../helper/ShieldHelper";
import {rememberTwitchSubscriptionMonths} from "../../../helper/TwitchSubscriptionDurationHelper";
import {waitForCommunitySubGift} from "../../../helper/CommunitySubGiftHelper";
import {awardEventRewards, parseSubTier} from "../../../helper/database/CurrencyHelper";

export default class SubGiftEvent extends BaseEvent {
    name = 'SubGift'
    eventTypes = ['onSubGift']
    configName = 'event_twitch_subgift'


    simulationFields = [
        { name: 'gifterId', type: 'text' as const, localeKey: 'events.simulation.fields.gifterId', default: '987654321' },
        { name: 'gifterDisplayName', type: 'text' as const, localeKey: 'events.simulation.fields.gifterDisplayName', default: 'TestGifter' },
        { name: 'userId', type: 'text' as const, localeKey: 'events.simulation.fields.userId', default: '456789123', required: true },
        { name: 'userDisplayName', type: 'text' as const, localeKey: 'events.simulation.fields.userDisplayName', default: 'GiftRecipient', required: true },
        {
            name: 'plan',
            type: 'select' as const,
            localeKey: 'events.simulation.fields.plan',
            default: '1000',
            required: true,
            options: [
                { title: 'Prime', value: 'Prime' },
                { title: 'Tier 1', value: '1000' },
                { title: 'Tier 2', value: '2000' },
                { title: 'Tier 3', value: '3000' },
            ],
        },
        {
            name: 'planName',
            type: 'text' as const,
            localeKey: 'events.simulation.fields.planName',
            default: 'Tier 1',
        },
        { name: 'months', type: 'number' as const, localeKey: 'events.simulation.fields.months', default: 1, min: 1, step: 1, required: true },
    ]

    protected async shouldHandleEvent(event: EasyEvent): Promise<boolean> {
        // Correlate the raw Twitch event before BaseEvent creates any UUID,
        // cooldown/query state, interaction, macro or asset work.
        return !(await waitForCommunitySubGift(event))
    }

    async handle(event: EasyEvent) {
        let plan = event.plan

        if(!isNaN(Number.parseInt(plan))) {
            plan = `${Number.parseInt(plan)/1000}`
        }

        logRegular(`sub gift from ${event.gifterDisplayName} to ${event.userDisplayName} in ${event.months} month on tier ${plan}`)

        // Single gifts only - community gifts are rewarded in CommunitySubEvent.
        if(!isShieldActive() && event.gifterId) {
            void awardEventRewards({id: event.gifterId, login: event.gifterName ?? '', display_name: event.gifterDisplayName ?? ''}, {type: 'gift_sub', tier: parseSubTier(event.plan), count: 1})
        }

        await rememberTwitchSubscriptionMonths(
            event.userId,
            event.months,
        )

        if(isShieldActive()) {
            logWarn('Shield mode active!')
            return
        }

        await this.triggerConfiguredEvent(event)

        await waitUntil(() => !isEventQueried(this.eventUuid), {timeout: WAIT_FOREVER})
    }
}