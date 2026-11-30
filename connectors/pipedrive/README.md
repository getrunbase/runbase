# Pipedrive automations with Runbase

Many sales teams keep Pipedrive as their active pipeline while building internal tools, scoring rules and custom workflows in Runbase. This connector lets Runbase workflows search Pipedrive records, upsert persons without creating duplicates, and open deals linked to the right person, organization and stage.

Every request goes directly to `api.pipedrive.com` using your personal API token, with no OAuth app setup required.

## What you can automate

- **Deduplicated lead sync**: find an existing Pipedrive person by email and update their contact details, or create a new person automatically when none exists.
- **Automated deal creation**: open a deal in the right pipeline stage whenever a form is submitted, an AI step qualifies a lead, or a Runbase record changes status.
- **Cross-CRM lookup**: search Pipedrive persons, organizations and deals before creating records or enriching Runbase tables.
- **Paginated CRM queries**: iterate through larger search result sets using Pipedrive's `nextCursor` pagination token.

## Triggers and actions

Pipedrive nodes are actions in Runbase. Workflows start from a record change, a schedule, an inbound webhook or a manual run, and call Pipedrive as a step.

**Upsert a person (`pipedrive.upsert_person`).** Searches Pipedrive persons by exact email match. If a matching person exists, updates their name and optional organization link, owner or visibility via `PATCH /api/v2/persons/{id}` while leaving existing emails untouched; when a phone is provided, fetches the existing record and appends the phone if not already present so existing phones are preserved. Otherwise creates a new person via `POST /api/v2/persons`. Returns the normalized person record along with `created: true | false`.

**Create a deal (`pipedrive.create_deal`).** Creates a new deal in Pipedrive (`POST /api/v2/deals`) with a required `title` and optional `value`, 3-letter ISO `currency`, `personId`, `organizationId`, `stageId`, `pipelineId`, `ownerId`, `status` (`open`, `won`, `lost`) and `expectedCloseDate` (`YYYY-MM-DD`).

**Search Pipedrive (`pipedrive.search`).** Searches persons, organizations and/or deals (`GET /api/v2/itemSearch`) by term. Filter with `itemTypes`, enable `exactMatch` for exact case-insensitive matching, cap results with `limit` (1 to 100), and pass `cursor` to read subsequent pages.

## Connect your Pipedrive account

Pipedrive connects through a personal API token stored as a Runbase workspace secret, under any name you like.

1. Sign in to Pipedrive and open **Personal preferences** (click your profile avatar in the top right).
2. Go to the **API** tab and copy your personal API token.
3. Add any Pipedrive step (`node.pipedrive.upsert_person`, `node.pipedrive.create_deal`, or `node.pipedrive.search`) to a workflow.
4. In the step's **Pipedrive API token** field, pick the secret that holds your token, or create one there (for example `Pipedrive sales`). Agents set the same field through MCP with the secret name. Each step can use a different account.

Runbase sends the token in the `x-api-token` HTTP header exclusively to `api.pipedrive.com` (never in URL query parameters) and redacts the token from error messages.

You can disconnect anytime by rotating the API token in Pipedrive or deleting the secret in Runbase.

## FAQ

**Can Runbase trigger workflows from Pipedrive events?**
Connectors ship action nodes only. To react to Pipedrive changes (such as a deal moving stages), create an inbound webhook in Runbase (`webhooks.create` + `trigger.webhook`) and register that URL in Pipedrive's Webhooks settings.

**Does this require a Pipedrive company subdomain?**
No. Requests are sent to `https://api.pipedrive.com/api/v2`, which routes by the `x-api-token` header without requiring a company-specific domain.

**How are Pipedrive rate limits handled?**
When Pipedrive returns HTTP `429 Too Many Requests`, the connector surfaces the status and retry metadata (`Retry-After` and `x-ratelimit-reset` headers) in the error message so workflows and operators know when to retry.

**Is Runbase open source?**
Yes. You can self-host Runbase so your Pipedrive syncs run directly from your own infrastructure.
