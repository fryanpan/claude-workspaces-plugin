# What deploy.ts reads to write the Worker's wrangler config and secrets.

output "script_name" {
  description = "The Worker's name."
  value       = cloudflare_workers_script.app.script_name
}

output "d1_database_id" {
  description = "The D1 database's id, for the wrangler config's binding."
  value       = cloudflare_d1_database.app.id
}
