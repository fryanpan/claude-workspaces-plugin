# Read back by `machine:deploy` (`infra/cloudflare/outputs.ts`).
# None is a credential: the state holds no token or secret.

output "access" {
  description = "Project label -> its Access application's audience and hostnames."
  value       = module.access.projects
}

output "access_team_domain" {
  description = "The Access organization's team domain (CF_ACCESS_TEAM_DOMAIN)."
  value       = data.cloudflare_zero_trust_organization.this.auth_domain
}

output "tunnels" {
  description = "Project label -> its named tunnel's id and names."
  value       = module.tunnel.tunnels
}

output "router_routes" {
  description = "Route key -> pattern of the board router Worker."
  value       = module.router.routes
}

output "share_link_routes" {
  description = "Route key -> pattern of the share-link Worker."
  value       = module.share_link.routes
}

output "names" {
  description = "Every name this stack gives Cloudflare (Access, both Workers). Read by each root's plan test, not by machine:deploy."
  value = {
    access             = module.access.names
    router_script      = module.router.script_name
    share_link_scripts = module.share_link.script_names
  }
}
