# Email sending with Resend

PulseMail sends transactional email through Resend's HTTP API. The API key stays on the server.

## Configure the sender

1. Create a Resend account and verify your sending domain under **Domains → Add Domain**.
2. Resend shows the DNS records it needs (a DKIM TXT record `resend._domainkey`, CNAME records for `send` and `rsend`, and a `_dmarc` TXT record). Add or update them at Whogohost exactly as shown, then click **Verify** in Resend. A new Resend account generates a new DKIM key, so an old `resend._domainkey` value must be replaced.
3. Create an API key in **API Keys** with "Sending access".
4. Set `RESEND_API_KEY` and `DEFAULT_FROM_EMAIL` in the server environment. For local development, put them in `.env` based on `.env.example`. On Render, add them under the service's **Environment** tab (which redeploys the service).
5. In PulseMail, the **From Email** must be an address on the verified domain (e.g. `hello@supportpulsemail.online`).

Without `RESEND_API_KEY`, the server simulates sends instead of delivering them.

Test only with real inboxes you control — sending to disposable/temporary addresses can get the account flagged.
