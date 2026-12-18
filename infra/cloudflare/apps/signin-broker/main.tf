# The shared sign-in service's Cloudflare side (infra/signin-broker/README.md):
# its D1 database, its Worker and that Worker's custom domain. The code is
# wrangler's: Terraform makes a placeholder script once, so the custom domain
# has something to point at on the first run, and then never touches it.
#
# Applied only by `.github/workflows/signin-broker.yml`, through deploy.ts,
# with the `cloudflare-prod` deploy token. No secret is a variable, a resource
# or an output here, so the state holds none: deploy.ts sends the Worker's
# secrets through Cloudflare's API instead.

provider "cloudflare" {}

data "cloudflare_zone" "app" {
  filter = {
    name    = var.zone_name
    account = { id = var.account_id }
  }
}

resource "cloudflare_d1_database" "app" {
  account_id = var.account_id
  name       = var.app_name

  # Its rows last minutes, but a new database would need its tables before the
  # next sign-in, so losing it is an outage.
  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_workers_script" "app" {
  account_id         = var.account_id
  script_name        = var.app_name
  main_module        = "placeholder.js"
  content            = "export default { fetch() { return new Response('Not deployed yet', { status: 503 }); } };"
  compatibility_date = "2026-11-01"

  # wrangler deploys the real code, its bindings and its secrets.
  lifecycle {
    ignore_changes = all
  }
}

resource "cloudflare_workers_custom_domain" "app" {
  account_id = var.account_id
  zone_id    = data.cloudflare_zone.app.id
  hostname   = var.hostname
  service    = cloudflare_workers_script.app.script_name
}
