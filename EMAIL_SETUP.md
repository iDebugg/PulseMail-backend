# Email sending with Brevo

PulseMail sends transactional email through Brevo's HTTP API. The API key stays on the server.

## Configure the sender

1. Create a Brevo account and generate an API key in **Settings → SMTP & API → API Keys**.
2. In Brevo, add and authenticate the sending domain you already own. Brevo will show the DNS records it needs. Add those records at Ugohost, keeping existing mail records intact, then wait for Brevo to verify the domain.
3. Add the exact sender address you want to use in Brevo and verify it if prompted.
4. Set `BREVO_API_KEY` and `DEFAULT_FROM_EMAIL` in the server environment. For local development, put them in `.env` based on `.env.example`. On Render, add them under the server service's environment variables and redeploy.
5. In PulseMail, use that verified address in the **From Email** field. Brevo accepts only an authorised sender address/domain.

The free Brevo plan currently allows up to 300 emails per day. Brevo account approval and sender authentication must be complete before real delivery works. Without `BREVO_API_KEY`, the server keeps its existing simulated-send behavior.
