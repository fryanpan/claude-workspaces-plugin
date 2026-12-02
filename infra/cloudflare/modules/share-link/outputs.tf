output "routes" {
  description = "Route key -> pattern of the share-link Worker."
  value       = { for key, r in cloudflare_workers_route.share_link : key => r.pattern }
}

output "script_names" {
  description = "The share-link Worker's script names (none without routes), so a root's plan test can check them."
  value       = keys(cloudflare_workers_script.share_link)
}
