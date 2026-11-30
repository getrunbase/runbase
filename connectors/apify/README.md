# Apify automations with Runbase

Your prospect lists should not stop at what a database vendor sells you. With Apify, Runbase can pull fresh data from the web on your own rules: every dentist in Lyon from Google Maps, the companies ranking for a keyword, the tech stack and contacts behind a website. The results land in your own tables, ready to score, enrich and route, and the workflow keeps running on schedule.

Apify hosts thousands of ready-made scrapers, called actors. Runbase can start any of them and read what it found, so a new data source is one step away, not a new tool to buy.

## What you can automate

- **Local lead lists**: find businesses by keyword and city on Google Maps, then upsert them into your CRM.
- **Account research**: analyse a prospect's website (stack, CMS, contacts, SEO signals) before a rep reaches out.
- **Search monitoring**: track who ranks on Google for the keywords that matter to you.
- **Scheduled refreshes**: re-run a scrape every week and only keep what is new.

## Triggers and actions

Apify is an action in Runbase. The workflow starts from a schedule, a new record, a webhook or a manual run.

**Run an Apify actor** (`apify.run_actor`). Starts an actor with a JSON input. Search the actor in the picker: it lists your own actors and, as soon as you type, the matching actors of the Apify Store. The step waits for the run to finish, up to 60 seconds (`waitForFinishSecs`, 0 to 60), and returns `runId`, `status`, `defaultDatasetId`, `startedAt` and `finishedAt`. `memoryMbytes` and `timeoutSecs` are passed to Apify as is.

**Get Apify dataset items** (`apify.get_dataset_items`). Reads the results of a run from its dataset: `datasetId`, `limit` (100 by default, 1000 max), `offset` and an optional list of `fields`. Returns `items`, `count` and `offset`.

**Pattern for long runs.** Run the actor, then read `defaultDatasetId` with the second step. If `status` is still `RUNNING` (big scrapes take minutes), add a wait or read the dataset in a later step or a scheduled workflow, once the run has finished.

## Input examples

Actor ids accept `username/name` or `username~name`.

**Website analysis**, [`api_harbor/website-intelligence`](https://apify.com/api_harbor/website-intelligence): stack, CMS, contacts, SEO signals.

```json
{
  "actorId": "api_harbor/website-intelligence",
  "input": { "urls": ["acme.com"] }
}
```

**Google Maps**, [`compass/crawler-google-places`](https://apify.com/compass/crawler-google-places): businesses by keyword and location.

```json
{
  "actorId": "compass/crawler-google-places",
  "input": {
    "searchStringsArray": ["dentist"],
    "locationQuery": "Lyon, France",
    "maxCrawledPlacesPerSearch": 50,
    "language": "en"
  }
}
```

**Google SERP**, [`lofomachines/google-serp-scraper`](https://apify.com/lofomachines/google-serp-scraper): search results for a list of queries.

```json
{
  "actorId": "lofomachines/google-serp-scraper",
  "input": {
    "query": ["crm for agencies"],
    "maxItems": 10,
    "country": "us",
    "language": "en"
  }
}
```

Each actor documents its full input on its Apify page, under **Input**.

## Connect your Apify account

1. In the [Apify console](https://console.apify.com), open **Settings › API & Integrations** and copy your personal API token.
2. In the Apify step, open the **Apify API token** field and pick the secret that holds your token, or create one there. Name it as you like, for example `Apify marketing`. Agents set the same field through MCP with the secret name.

Runbase sends the token only to `api.apify.com`, and never shows it in errors. You can disconnect anytime: revoke the token in Apify, or delete the secret in Runbase.

**Cost.** Runs use your own Apify credits, at the price set by each actor. Check the pricing on the actor's page, and keep `maxItems`-style limits in the input so a scheduled run stays within budget.

## FAQ

**Which actors can I run?**
Any actor your token can access: your own, and public actors from the Apify Store.

**What if the run takes longer than 60 seconds?**
The step returns with `status: RUNNING`. Read the dataset in a later step once the run has finished.

**Is Runbase open source?**
Yes. You can self-host it, and your scraped data then stays on your servers.
