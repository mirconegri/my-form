# Examples

Copy-paste contact forms for common static-site setups. Every example posts
to your own my-form backend: replace `https://form.example.com/contact`
with your deployment URL and add your site origin to `ALLOWED_ORIGINS`.

- [`plain-html/`](plain-html/) — a single HTML file, no build step
- [`astro/`](astro/) — an Astro component
- [`hugo/`](hugo/) — a Hugo shortcode
- [`wordpress/`](wordpress/) — a WordPress shortcode (small plugin file)

Fields: `name`, `email`, `message` and the `privacy` consent checkbox are
required; `subject`, `phone` and one `attachment` file (PDF/PNG/JPG/TXT,
max 2 MB) are optional. Keep the hidden `website` honeypot field: bots fill
it in, humans never see it.

Multi-site: add a hidden `_form` field with your site key and configure
`FORMS` on the backend.

Every example disables its button while sending, aborts a hung request
after 15 seconds keeping the typed text, and sends an `_idempotency`
key that is reused on retry, so a resubmit after a timeout is saved once.

Optional, and appreciated: a small "Powered by my-form" link under the form
helps other people find the project.

```html
<p><small>Powered by <a href="https://github.com/mirconegri/my-form">my-form</a></small></p>
```
