# What staging plans from its own committed terraform.tfvars, against a mock
# provider: no token, no account, no state, no network call. Run by `bun run
# check:cloudflare-tf`. The fixture below sets only what the gitignored
# configs and the account would; it never sets name_prefix,
# router_script_name or share_link_script_name, so every name asserted here
# comes from staging's terraform.tfvars.

mock_provider "cloudflare" {}

# Declared, with no default, so the module runs below can pass them on; their
# values come from terraform.tfvars.
variable "name_prefix" {
  type = string
}

variable "router_script_name" {
  type = string
}

variable "share_link_script_name" {
  type = string
}

variables {
  account_id  = "0123456789abcdef0123456789abcdef"
  zone_id     = "fedcba9876543210fedcba9876543210"
  zone        = "harborlight.test"
  one_address = "workspaces.harborlight.test"
  project_origins = {
    riverbend = "riverbend-origin.harborlight.test"
  }
  project_hosts = {
    riverbend = "riverbend-workspaces.harborlight.test"
  }
  tunnels = {
    riverbend = {
      name        = "cw-riverbend"
      origin      = "riverbend-origin.harborlight.test"
      public_host = "riverbend-workspaces.harborlight.test"
    }
  }
  access_projects = {
    riverbend = {
      hosts          = ["riverbend-workspaces.harborlight.test"]
      emails         = []
      email_domains  = []
      service_tokens = ["relay riverbend"]
    }
  }
  service_token_ids = {}
  share_link_routes = ["share.harborlight.test/share/*"]
}

run "the_root_plans_with_its_own_names" {
  command = plan

  assert {
    condition     = var.name_prefix == "staging " && var.router_script_name == "board-router-staging" && var.share_link_script_name == "share-link-gate-staging"
    error_message = "staging's names come from its committed terraform.tfvars"
  }

  assert {
    condition     = keys(module.stack.router_routes) == ["riverbend"] && keys(module.stack.tunnels) == ["riverbend"]
    error_message = "the root plans the router route and the tunnel for each project"
  }
}

run "every_access_name_carries_the_staging_prefix" {
  command = plan

  module {
    source = "../../modules/access"
  }

  variables {
    session_duration = "24h"
    projects         = var.access_projects
    name_prefix      = var.name_prefix
  }

  assert {
    condition     = cloudflare_zero_trust_access_application.project["riverbend"].name == "staging board riverbend" && cloudflare_zero_trust_access_policy.service_tokens["riverbend"].name == "staging riverbend service tokens" && cloudflare_zero_trust_access_service_token.project["relay riverbend"].name == "staging relay riverbend"
    error_message = "the tfvars prefix reaches every Access name"
  }
}

run "the_workers_are_staging_scripts_not_prod_ones" {
  command = plan

  module {
    source = "../../modules/router-worker"
  }

  variables {
    script_name   = var.router_script_name
    worker_source = "../../../board-router-worker/worker.js"
  }

  assert {
    condition     = cloudflare_workers_script.router.script_name == "board-router-staging"
    error_message = "staging's router is its own script, never prod's board-router"
  }
}

run "the_share_link_worker_is_a_staging_script" {
  command = plan

  module {
    source = "../../modules/share-link"
  }

  variables {
    script_name   = var.share_link_script_name
    worker_source = "../../../share-link-worker/worker.js"
    routes        = { share = "share.harborlight.test/share/*" }
  }

  assert {
    condition     = keys(cloudflare_workers_script.share_link) == ["share-link-gate-staging"]
    error_message = "staging's share-link Worker is its own script, never prod's share-link-gate"
  }
}
