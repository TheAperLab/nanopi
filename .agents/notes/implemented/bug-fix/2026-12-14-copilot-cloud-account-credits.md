# Agent Note: Copilot cloud account credits

Status: implemented

## Problem

GitHub can return a `premium_interactions` snapshot with zero entitlement and zero usage alongside an active `chat` credit allocation. Reading only the premium bucket displays zero account usage even when the account has used credits and the cloud task reports its own usage.

## Decision

The account lookup uses the premium snapshot when it carries a credit balance, and falls back to the chat snapshot. A bucket must use credit billing. A zeroed bucket with a zero entitlement and no unlimited allocation is skipped. The report uses GitHub's `credits_used` value because GitHub can round it differently from the remaining allocation. `/usage` independently displays the current cloud session's usage from its task or turn events.

## Alternatives considered

Deriving usage from entitlement minus the remaining balance could expose more decimal places. GitHub also reports the amount used explicitly, and the two fields can be rounded differently, so the report uses the explicit amount.

## Consequences

The account lookup tests cover the zeroed premium bucket, a bucket marked unavailable, and a bucket marked as legacy request billing. The cloud terminal test checks both credit scopes in the `/usage` dialog.
