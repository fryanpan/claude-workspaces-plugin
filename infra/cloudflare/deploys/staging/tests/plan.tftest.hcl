# What staging plans from its own committed terraform.tfvars, against a mock
# provider: no token, no account, no state, no network call. Run by `bun run
# check:cloudflare-tf`. The fixture below sets only what the gitignored
# configs and the account would; it never sets name_prefix,
# router_script_name or share_link_script_name, so every name asserted here
# comes from staging's terraform.tfvars. Every assertion reads the root's
# own plan (through module.stack's names output), so a staging main.tf that
# dropped or crossed a name would fail here.

mock_provider "cloudflare" {}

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
      email_domains  = ["harborlight.test"]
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

  assert {
    condition     = module.stack.names.access.applications == { riverbend = "staging board riverbend" }
    error_message = "staging's Access application carries the tfvars prefix"
  }

  assert {
    condition     = module.stack.names.access.people_policies == { riverbend = "staging riverbend people" }
    error_message = "staging's people policy carries the tfvars prefix"
  }

  assert {
    condition     = module.stack.names.access.service_token_policies == { riverbend = "staging riverbend service tokens" } && module.stack.names.access.service_tokens == { "relay riverbend" = "staging relay riverbend" }
    error_message = "staging's service-token policy and token carry the tfvars prefix"
  }
}

run "the_workers_are_staging_scripts_not_prod_ones" {
  command = plan

  assert {
    condition     = module.stack.names.router_script == "board-router-staging"
    error_message = "staging's router is its own script, never prod's board-router"
  }

  assert {
    condition     = module.stack.names.share_link_scripts == ["share-link-gate-staging"]
    error_message = "staging's share-link Worker is its own script, never prod's share-link-gate"
  }
}
