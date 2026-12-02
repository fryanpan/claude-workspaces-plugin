output "routes" {
  description = "Route key -> pattern."
  value       = local.routes
}

output "script_name" {
  description = "The router Worker's script name, so a root's plan test can check it."
  value       = cloudflare_workers_script.router.script_name
}
