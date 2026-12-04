#!/usr/bin/env bash
# CI only (.github/workflows/ci.yml, jobs `test` and `bun-test`): let the
# sandbox / namespace integration tests really run bwrap on Linux CI runners
# (both GitHub-hosted Ubuntu runners and pre-configured self-hosted runners).
#
# Best-effort by design: this script never fails the job. Every test that needs
# bwrap has a runtime gate and skips loudly when the host cannot do it. The job
# of this script is to make sure that does NOT happen on CI, and to raise a
# ::warning:: annotation when it does anyway.
#
# Fast-path for pre-configured runners (e.g. non-root self-hosted runners
# without passwordless sudo): probe single-level and nested bwrap FIRST. When
# both already work, exit 0 immediately without invoking sudo/sysctl/apt.
#
# Privileged host repair (sysctl / apt install / AppArmor profile unload) is
# attempted ONLY on GitHub-hosted runners (RUNNER_ENVIRONMENT=github-hosted),
# which are throwaway VMs destroyed after the job. On persistent self-hosted
# slots the probe failure is reported as a loud warning with the required
# preconfiguration instead — the job must never mutate a shared host that
# serves other slots, concurrent jobs and later runs.
#
# Host settings (GitHub-hosted only, attempted when the initial probe fails),
# each one measured on the runner image that needed it:
#  1. Ubuntu >= 23.10 sets kernel.apparmor_restrict_unprivileged_userns=1. An
#     unconfined bwrap then fails at once with "setting up uid map: Permission
#     denied".
#  2. ubuntu-24.04 images do not ship bubblewrap. Run apt-get update first: the
#     image's apt index lags the mirror. A superseded 0.9.0-1ubuntu0.1 made
#     every mirror return 404 (master CI was red from it on 2026-09-19).
#  3. ubuntu-26.04 images (`ubuntu-latest` since 2026-11) ship bubblewrap 0.11
#     and load AppArmor's bwrap-userns-restrict profile. /usr/bin/bwrap may still
#     create namespaces, but every process it runs is confined as
#     `bwrap//&unpriv_bwrap`, which denies all capabilities. A bwrap started
#     inside a bwrap therefore cannot set up its namespaces. The kernel logs
#     apparmor="DENIED" operation="capable" profile="unpriv_bwrap"
#     capname="sys_admin", and bwrap prints "No permissions to create a new
#     namespace, likely because the kernel does not allow non-privileged user
#     namespaces". The sysctl in (1) does not lift a loaded profile's explicit
#     deny. Unloading the profile gives the same unconfined bwrap as on 24.04,
#     which is what the tests were written against. On GitHub-hosted runners
#     this only changes the throwaway VM; on persistent self-hosted runners the
#     whole repair block is skipped by the environment gate below.
set -u

# Probe what the tests actually run, with the namespace set from
# test/linux-isolation.test.ts. The old one-level probe (`bwrap --bind / /
# --unshare-user`) printed "OK" on ubuntu-26.04 while every nested case failed.
ns=(--ro-bind / / --unshare-user --unshare-pid --unshare-net --proc /proc --dev /dev --)

if command -v bwrap >/dev/null 2>&1 \
  && bwrap "${ns[@]}" /bin/true >/dev/null 2>&1 \
  && bwrap "${ns[@]}" bwrap "${ns[@]}" /bin/true >/dev/null 2>&1; then
  echo "bwrap userns OK — sandbox integration tests will run for real"
  echo "nested bwrap OK — nested-namespace cases will run for real"
  exit 0
fi

# Initial probe failed. The repair block mutates the host globally and has no
# restore step, so it is restricted to throwaway GitHub-hosted runners;
# RUNNER_ENVIRONMENT is injected by the runner agent ("github-hosted" or
# "self-hosted"). Persistent self-hosted slots must be preconfigured by the
# runner administrator — a job mutating them would affect every concurrent slot
# and later job on the same machine.
runner_environment="${RUNNER_ENVIRONMENT:-}"
# Test seam: the profile path is fixed in production, but the regression tests
# point this at a sandbox file so the unload branch is exercised without ever
# touching the host's real /etc/apparmor.d profile.
export apparmor_profile_path="${BOTMUX_CI_BWRAP_APPARMOR_PROFILE:-/etc/apparmor.d/bwrap-userns-restrict}"

if [ "$runner_environment" = "github-hosted" ]; then
  # GitHub-hosted Ubuntu runners have passwordless sudo; a non-root shell uses
  # `sudo -n` so missing credentials fail fast instead of blocking on a password
  # prompt.
  #
  # A healthy runner finishes the privileged part in about 10s. A hung sudo/apt
  # prints nothing and would otherwise burn the whole job timeout, and `|| true`
  # does not help while it hangs, so the whole block is capped at 90s.
  if [ "$(id -u)" -eq 0 ] || command -v sudo >/dev/null 2>&1; then
    timeout -k 15s 90s bash -c '
      if [ "$(id -u)" -eq 0 ]; then
        run_priv() { "$@"; }
      else
        run_priv() { sudo -n "$@" </dev/null; }
      fi
      run_priv sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 || true
      command -v bwrap >/dev/null 2>&1 || (run_priv apt-get update && run_priv apt-get install -y bubblewrap) || true
      if [ -e "$apparmor_profile_path" ]; then
        run_priv apparmor_parser -R "$apparmor_profile_path" \
          && echo "unloaded AppArmor profile ${apparmor_profile_path##*/} (bwrap, unpriv_bwrap)" || true
      fi
    ' || echo "bwrap setup timed out — continuing without a confirmed sandbox"
  else
    echo "bwrap probe failed and sudo is unavailable — skipping privileged host setup"
  fi
else
  echo "::warning title=bwrap-setup-skipped-self-hosted::bwrap setup skipped on self-hosted runner: bwrap probe failed on a persistent runner (RUNNER_ENVIRONMENT=${runner_environment:-unset}); this job will not modify the host (no sysctl/apt/AppArmor). Preconfigure the runner host: install bubblewrap, permit unprivileged user namespaces (kernel.apparmor_restrict_unprivileged_userns=0 or an equivalent policy), and remove or adjust the bwrap-userns-restrict AppArmor profile in the runner image or provisioning. Sandbox integration tests will skip loudly while bwrap stays unavailable."
fi

if err=$(bwrap "${ns[@]}" /bin/true 2>&1); then
  echo "bwrap userns OK — sandbox integration tests will run for real"
else
  echo "::warning title=bwrap unavailable::sandbox integration tests will skip (see their runtime gates): ${err:-no output}"
fi

if err=$(bwrap "${ns[@]}" bwrap "${ns[@]}" /bin/true 2>&1); then
  echo "nested bwrap OK — nested-namespace cases will run for real"
else
  echo "::warning title=nested bwrap unavailable::nested-namespace cases in test/linux-isolation.test.ts will skip: ${err:-no output}"
fi

exit 0
