// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// Containers must not get the VM account's token from the metadata server (Daatan/platform#58).
// The rule is written three times (add, remove, check): they must be the same rule.
const GCP = resolve(__dirname, '../../infra/gcp')
const unit = readFileSync(join(GCP, 'systemd/daatan-block-metadata.service'), 'utf8')
const bootstrap = readFileSync(join(GCP, 'vm-bootstrap.sh'), 'utf8')
const RULE =
  '-d 169.254.169.254/32 -p tcp -m tcp ! --dport 53 -j REJECT --reject-with icmp-port-unreachable'

describe('daatan-block-metadata.service', () => {
  it('adds, checks and removes one and the same rule', () => {
    for (const op of ['-C', '-I', '-D']) expect(unit).toContain(`iptables ${op} DOCKER-USER ${RULE}`)
    expect(bootstrap).toContain(`iptables -C DOCKER-USER ${RULE}`)
  })

  it('comes back after a reboot, once docker is up', () => {
    expect(unit).toContain('After=docker.service')
    expect(unit).toContain('WantedBy=multi-user.target')
    expect(bootstrap).toContain('systemctl enable "$BLOCK_UNIT"')
  })

  it('is installed on staging too, before the staging-only part', () => {
    expect(bootstrap.indexOf('BLOCK_UNIT=')).toBeLessThan(bootstrap.indexOf('if [ "$ENVIRONMENT" != staging ]'))
  })
})
