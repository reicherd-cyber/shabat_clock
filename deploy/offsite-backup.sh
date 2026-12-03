#!/usr/bin/env bash
# Off-site backup of the few files that exist ONLY on the droplet — encrypted, then
# uploaded to Google Drive. The droplet's own daily backups live in the same
# DigitalOcean account as everything else; this copy survives losing that account.
#
# What goes in (a few MB): the MQTT broker's password/ACL files and device CA key
# (losing the CA key means re-onboarding every Shelly), both apps' .env files, the
# database CA certificate, data/ (voicemail, call recordings, APK), nginx sites,
# Let's Encrypt certificates, sshd/fail2ban/ufw config, the pm2 process list and
# root's crontab. NOT the database — DigitalOcean keeps that (7 days, to the minute).
#
# Installed on the droplet as /usr/local/sbin/offsite-backup.sh, weekly from cron:
#   30 2 * * 0 /usr/local/sbin/offsite-backup.sh >> /var/log/offsite-backup.log 2>&1
#
# One-time setup
#   apt-get install -y rclone gnupg
#   rclone config create gdrive drive scope=drive.file     (Google sign-in; access is
#       limited to files this backup itself creates)
#   the passphrase, typed by the owner, in /root/.offsite-backup-pass (chmod 600)
#
# To restore on any computer with gpg (asks for the passphrase):
#   gpg -d voice-YYYYMMDD-HHMM.tar.gz.gpg | tar -xzf - -C /some/empty/folder
set -euo pipefail

PASS_FILE="${PASS_FILE:-/root/.offsite-backup-pass}"
REMOTE="${REMOTE:-gdrive:zimna-server-backups}"
KEEP_DAYS="${KEEP_DAYS:-120}"

[ -s "$PASS_FILE" ] || { echo "!! no passphrase in $PASS_FILE — nothing uploaded"; exit 1; }
[ "$(stat -c %a "$PASS_FILE")" = "600" ] || chmod 600 "$PASS_FILE"
command -v rclone >/dev/null && command -v gpg >/dev/null || { echo "!! rclone / gpg missing"; exit 1; }

WORK="$(mktemp -d)"; chmod 700 "$WORK"; trap 'rm -rf "$WORK"' EXIT
NAME="voice-$(date -u +%Y%m%d-%H%M).tar.gz.gpg"

crontab -l > "$WORK/root-crontab.txt" 2>/dev/null || true

# Only paths that exist (tar fails on a missing one).
PATHS=()
for p in etc/mosquitto etc/nginx etc/letsencrypt etc/ssh/sshd_config etc/ssh/sshd_config.d etc/fail2ban etc/ufw \
         opt/shabat_clock/.env opt/shabat_clock-dev/.env opt/shabat_clock/ca-certificate.crt \
         opt/shabat_clock/data opt/shabat_clock-dev/data opt/shabat_clock/ecosystem.config.cjs root/.pm2/dump.pm2; do
  [ -e "/$p" ] && PATHS+=("$p")
done

echo "==> $(date -u +%FT%TZ) packing ${#PATHS[@]} paths"
tar -czf - -C / "${PATHS[@]}" -C "$WORK" root-crontab.txt \
  | gpg --batch --yes --pinentry-mode loopback --passphrase-file "$PASS_FILE" --symmetric --cipher-algo AES256 -o "$WORK/$NAME"

# Prove the file opens with the passphrase and holds the critical pieces BEFORE uploading.
LIST="$(gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$PASS_FILE" -d "$WORK/$NAME" | tar -tzf -)"
for must in etc/mosquitto/passwd etc/mosquitto/certs/device-ca.key opt/shabat_clock/.env; do
  echo "$LIST" | grep -qx "$must" || { echo "!! $must is missing from the archive — not uploaded"; exit 1; }
done
echo "    $NAME: $(du -h "$WORK/$NAME" | cut -f1), $(echo "$LIST" | wc -l) entries, opens with the passphrase"

echo "==> uploading to $REMOTE"
rclone copy "$WORK/$NAME" "$REMOTE"
rclone lsf "$REMOTE" --files-only | grep -qx "$NAME" || { echo "!! upload not found on the remote"; exit 1; }

# Old copies: keep roughly four months.
rclone delete --min-age "${KEEP_DAYS}d" "$REMOTE" 2>/dev/null || true
echo "==> done. On the drive now: $(rclone lsf "$REMOTE" --files-only | wc -l) backup(s), newest $NAME"
