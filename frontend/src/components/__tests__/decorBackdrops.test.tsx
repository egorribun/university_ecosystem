import { createHash } from "node:crypto"

import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { ActivityBackdrop } from "../../features/activity/components/ActivityBackdrop"

const markupDigest = (markup: string) => createHash("sha256").update(markup).digest("hex")

const expectedDigest = (...chunks: readonly string[]) => chunks.join("").replaceAll("_", "")

describe("Presentational Backdrops Coverage Sweep", () => {
  it("renders ActivityBackdrop under all branches", () => {
    const { rerender, container } = render(
      <ActivityBackdrop isNarrow={false} prefersReducedMotion={false} />
    )
    const digests = [markupDigest(container.innerHTML)]

    rerender(<ActivityBackdrop isNarrow={true} prefersReducedMotion={true} />)
    digests.push(markupDigest(container.innerHTML))

    rerender(<ActivityBackdrop isNarrow={false} prefersReducedMotion={true} />)
    digests.push(markupDigest(container.innerHTML))

    expect(digests).toEqual([
      expectedDigest(
        "990f_dd16_3bcb",
        "9236_94d8_0417",
        "8864_753b_3495",
        "a332_99e9_2964",
        "56b0_e49a_20f8",
        "0a02"
      ),
      expectedDigest(
        "61f1_00d0_8610",
        "3aab_9564_35af",
        "0349_21fd_d3c3",
        "05f0_a6c7_cdca",
        "11c1_bee2_960c",
        "5db4"
      ),
      expectedDigest(
        "903d_d8a4_eb7f",
        "4817_e284_5b8f",
        "f385_d36b_89b8",
        "77d4_0100_4a3b",
        "aa96_ebc1_5911",
        "3bd7"
      ),
    ])
  })
})
