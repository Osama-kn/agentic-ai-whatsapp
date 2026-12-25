# Esquisse de l'architecture : une image, deux services Cloud Run isolés.
# Chaque service a sa propre identité, sa base et ses secrets.

terraform {
  required_version = ">= 1.7"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0"
    }
  }
  # À prévoir : backend "gcs" pour partager l'état et le verrouiller.
}

variable "project_id" {
  description = "Projet Google Cloud"
  type        = string
}

variable "region" {
  description = "Région de déploiement"
  type        = string
  default     = "europe-west1"
}

variable "image" {
  description = "Image complète, de préférence avec son empreinte (…@sha256:…)"
  type        = string
}

variable "whatsapp" {
  description = "Compte WhatsApp Business et numéro initial de chaque service"
  type = map(object({
    waba_id         = string
    phone_number_id = string
  }))
  # Clés attendues : "commandes" et "ordonnances"
}

provider "google" {
  project = var.project_id
  region  = var.region
}

locals {
  services = toset(["commandes", "ordonnances"])

  # Variable d'environnement => suffixe du secret
  secrets = {
    WHATSAPP_TOKEN        = "whatsapp-token"
    WHATSAPP_APP_SECRET   = "whatsapp-app-secret"
    WHATSAPP_VERIFY_TOKEN = "whatsapp-verify-token"
    ADMIN_PASSWORD        = "admin-password"
    DATABASE_URL          = "database-url"
  }

  secrets_par_service = {
    for p in setproduct(local.services, keys(local.secrets)) :
    "${p[0]}-${local.secrets[p[1]]}" => p[0]
  }
}

# --- Identités d'exécution : une par service ---

resource "google_service_account" "service" {
  for_each     = local.services
  account_id   = "wa-${each.key}"
  display_name = "Service WhatsApp ${each.key}"
}

# Seul l'assistant de commande appelle Gemini. Pas de clé : l'identité suffit.
resource "google_project_iam_member" "gemini" {
  project = var.project_id
  role    = "roles/aiplatform.user"
  member  = google_service_account.service["commandes"].member
}

resource "google_project_iam_member" "sql" {
  for_each = local.services
  project  = var.project_id
  role     = "roles/cloudsql.client"
  member   = google_service_account.service[each.key].member
}

# --- Secrets : créés ici, valeurs ajoutées hors Terraform pour ne pas finir dans l'état ---

resource "google_secret_manager_secret" "service" {
  for_each  = local.secrets_par_service
  secret_id = each.key
  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_iam_member" "lecture" {
  for_each  = local.secrets_par_service
  secret_id = google_secret_manager_secret.service[each.key].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.service[each.value].member
}

# --- Services applicatifs ---

resource "google_cloud_run_v2_service" "service" {
  for_each = local.services
  name     = "wa-${each.key}"
  location = var.region

  template {
    # Lien entre le service et son identité d'exécution.
    service_account = google_service_account.service[each.key].email

    scaling {
      min_instance_count = 1
      max_instance_count = 3
    }

    containers {
      image = var.image

      resources {
        limits = { cpu = "1", memory = "512Mi" }
        # Les messages sont traités après la réponse 200 à Meta :
        # le processeur doit rester alloué entre deux requêtes.
        cpu_idle = false
      }

      env {
        name  = "APP"
        value = each.key
      }
      env {
        name  = "WHATSAPP_WABA_ID"
        value = var.whatsapp[each.key].waba_id
      }
      env {
        name  = "WHATSAPP_PHONE_NUMBER_ID"
        value = var.whatsapp[each.key].phone_number_id
      }

      # Présent sur l'assistant de commande seulement : active Gemini via Vertex AI.
      dynamic "env" {
        for_each = each.key == "commandes" ? [var.project_id] : []
        content {
          name  = "GOOGLE_CLOUD_PROJECT"
          value = env.value
        }
      }

      dynamic "env" {
        for_each = local.secrets
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.service["${each.key}-${env.value}"].secret_id
              version = "latest"
            }
          }
        }
      }

      startup_probe {
        http_get {
          path = "/sante"
        }
      }

      volume_mounts {
        name       = "cloudsql"
        mount_path = "/cloudsql"
      }
    }

    volumes {
      name = "cloudsql"
      cloud_sql_instance {
        instances = [google_sql_database_instance.principale[each.key].connection_name]
      }
    }
  }

  depends_on = [google_secret_manager_secret_iam_member.lecture]
}

# Meta doit joindre /webhook. La signature HMAC protège cette route, un mot de passe /admin.
resource "google_cloud_run_v2_service_iam_member" "public" {
  for_each = local.services
  name     = google_cloud_run_v2_service.service[each.key].name
  location = var.region
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# --- Bases : une instance par service, les données de santé ne côtoient pas les commandes ---

resource "google_sql_database_instance" "principale" {
  for_each            = local.services
  name                = "wa-${each.key}"
  database_version    = "POSTGRES_16"
  region              = var.region
  deletion_protection = true

  settings {
    edition = "ENTERPRISE"
    tier    = "db-g1-small"
    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
    }
  }
}

output "webhooks" {
  description = "URL à déclarer dans la configuration du webhook Meta"
  value       = { for k, s in google_cloud_run_v2_service.service : k => "${s.uri}/webhook" }
}

# --- Autres ressources, décrites sans être écrites ---
#
# google_project_service
#   Active run, sqladmin, secretmanager, artifactregistry et aiplatform.
#   Tout le reste en dépend.
#
# google_artifact_registry_repository "images"
#   Reçoit l'image construite par la CI ; doit exister avant les services.
#   La CI y écrit, l'agent de service Cloud Run y lit.
#
# google_sql_database et google_sql_user
#   Base et utilisateur de chaque instance. Leur mot de passe compose DATABASE_URL :
#   postgres://USER:MDP@/BASE?host=/cloudsql/PROJET:REGION:INSTANCE
#
# google_iam_workload_identity_pool(_provider) + compte de déploiement
#   Permettent à GitHub Actions de déployer sans clé, depuis ce dépôt et la branche main seulement.
#   Rôles : run.developer, artifactregistry.writer, et iam.serviceAccountUser sur les deux identités.
#
# google_monitoring_alert_policy
#   Alerte sur les journaux « envoi à vérifier », « message entrant en échec » et sur /sante.
#   Dépend des services et d'un google_monitoring_notification_channel.
