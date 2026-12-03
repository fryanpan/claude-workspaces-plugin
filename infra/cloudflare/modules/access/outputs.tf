output "projects" {
  description = "Project label -> its application's audience and hostnames."
  value = {
    for label, app in cloudflare_zero_trust_access_application.project : label => {
      aud   = app.aud
      hosts = var.projects[label].hosts
    }
  }
}

output "names" {
  description = "The name of every Access application, policy and service token, so a root's plan test can check the prefix."
  value = {
    applications           = { for label, app in cloudflare_zero_trust_access_application.project : label => app.name }
    people_policies        = { for label, p in cloudflare_zero_trust_access_policy.people : label => p.name }
    service_token_policies = { for label, p in cloudflare_zero_trust_access_policy.service_tokens : label => p.name }
    service_tokens         = { for key, t in cloudflare_zero_trust_access_service_token.project : key => t.name }
  }
}
