# The shared sign-in service's root against a mock provider: no token, no
# account, no state. Run by `bun run check:cloudflare-tf`.

mock_provider "cloudflare" {
  mock_data "cloudflare_zone" {
    defaults = {
      id = "0123456789abcdef0123456789abcdef"
    }
  }
}

variables {
  account_id = "fedcba9876543210fedcba9876543210"
  app_name   = "riverbend-signin"
  zone_name  = "harborlight.test"
  hostname   = "signin.harborlight.test"
}

run "the_service_gets_its_database_and_its_domain" {
  command = plan

  assert {
    condition     = cloudflare_d1_database.app.name == "riverbend-signin"
    error_message = "the database is named for the service"
  }

  assert {
    condition = (
      cloudflare_workers_custom_domain.app.hostname == "signin.harborlight.test" &&
      cloudflare_workers_custom_domain.app.service == "riverbend-signin" &&
      cloudflare_workers_custom_domain.app.zone_id == "0123456789abcdef0123456789abcdef"
    )
    error_message = "the hostname is the Worker's custom domain, in the zone read back"
  }
}

run "a_hostname_outside_the_zone_is_refused" {
  command = plan

  variables {
    hostname = "signin.saltmarsh.test"
  }

  expect_failures = [var.hostname]
}

run "the_zone_itself_is_refused" {
  command = plan

  variables {
    hostname = "harborlight.test"
  }

  expect_failures = [var.hostname]
}
