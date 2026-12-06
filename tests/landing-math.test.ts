import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DOMAIN,
  EXISTING_LIQUIDITY,
  LANDING_PRESETS,
  SPOT,
  evaluateLandingPreset,
  liquidityCrossSection,
  samplePayoffCurve,
} from '../apps/studio/src/landing-math.ts'

test('landing presets conserve assets and satisfy reserve minimums at spot', () => {
  for (const preset of LANDING_PRESETS) {
    const atSpot = evaluateLandingPreset(preset.id, SPOT)
    assert.ok(
      Math.abs(atSpot.compiledValue - atSpot.holdValue) < 1e-6,
      `${preset.id} compiled value at spot must match hold value`,
    )
    assert.ok(atSpot.freeBase >= 0, `${preset.id} freeBase must be nonnegative`)
    assert.ok(
      atSpot.freeQuote >= preset.reserveTarget,
      `${preset.id} freeQuote (${atSpot.freeQuote}) must meet reserve (${preset.reserveTarget})`,
    )
    assert.ok(atSpot.lpBase >= 0 && atSpot.lpQuote >= 0)
  }
})

test('landing preset payoff curves are monotonic, concave, and bounded by hold', () => {
  for (const preset of LANDING_PRESETS) {
    const curve = samplePayoffCurve(preset.id, 60)
    assert.ok(curve.length >= 60)
    assert.equal(curve[0]?.price, DOMAIN[0])
    assert.equal(curve[curve.length - 1]?.price, DOMAIN[1])

    for (let i = 0; i < curve.length; i++) {
      const pt = curve[i]
      assert.ok(
        pt.compiled <= pt.hold + 1e-6,
        `${preset.id} compiled payoff cannot exceed hold at price ${pt.price}`,
      )
      if (i > 0) {
        const prev = curve[i - 1]
        assert.ok(
          pt.compiled >= prev.compiled - 1e-6,
          `${preset.id} payoff must be nondecreasing between ${prev.price} and ${pt.price}`,
        )
      }
      if (i >= 2) {
        const p0 = curve[i - 2]
        const p1 = curve[i - 1]
        const slope1 = (p1.compiled - p0.compiled) / (p1.price - p0.price)
        const slope2 = (pt.compiled - p1.compiled) / (pt.price - p1.price)
        assert.ok(
          slope2 <= slope1 + 1e-6,
          `${preset.id} payoff must be concave around ${p1.price}`,
        )
      }
    }
  }
})

test('liquidity cross-section partitions the price domain without gaps', () => {
  for (const preset of LANDING_PRESETS) {
    const bins = liquidityCrossSection(preset.id)
    assert.ok(bins.length >= EXISTING_LIQUIDITY.length)
    assert.equal(bins[0]?.lower, DOMAIN[0])
    assert.equal(bins[bins.length - 1]?.upper, DOMAIN[1])
    for (let i = 0; i < bins.length; i++) {
      const bin = bins[i]
      assert.ok(bin.upper > bin.lower)
      assert.ok(bin.existing >= 0 && bin.proposed >= 0)
      if (i > 0) {
        assert.equal(bin.lower, bins[i - 1]?.upper)
      }
    }
  }
})
