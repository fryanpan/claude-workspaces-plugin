# Every value comes from `infra/signin-broker/deploy.ts`: the names from its
# APP constant, the account from ci-credentials.ts. None is a secret.

variable "account_id" {
  description = "The Cloudflare account the service lives in."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.account_id))
    error_message = "account_id must be 32 hex digits."
  }
}

variable "app_name" {
  description = "The Worker's name, which the D1 database shares."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,62}$", var.app_name))
    error_message = "app_name must be lower-case letters, digits and dashes."
  }
}

variable "zone_name" {
  description = "The Cloudflare zone the hostname sits in."
  type        = string
}

variable "hostname" {
  description = "The service's public hostname, served by the Worker as a custom domain."
  type        = string

  validation {
    condition     = endswith(var.hostname, ".${var.zone_name}")
    error_message = "hostname must be a subdomain of zone_name."
  }
}
