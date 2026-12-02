import { normalizeId } from "@/lib/record-ids"

// Reads record ids from a CSV of any size a piece at a time, so a file of tens of millions of ids never has to fit
// in memory, and so a stopped job can carry on from a byte offset.
//
// - The file is read in slices (1 MB by default) and cut only at a line feed byte (0x0A). In UTF-8 that byte never
//   occurs inside a multi-byte character, so a slice boundary can't split one; whatever follows the last complete
//   record in a slice is simply read again with the next slice. Nothing is lost or read twice.
// - A quoted field may hold line breaks: a record ends only at a line feed outside quotes (an even number of quote
//   characters so far).
// - Every id comes with the byte offset just past its record, so after any batch the caller can save exactly where
//   to start next time.
// - The id column is chosen once, from the first record(s): a header named record_id / Record ID / Id (and similar),
//   otherwise the first column holding a record id. That choice is part of the saved state, so resuming mid-file
//   doesn't have to see the header again. Lines starting with # and blank lines are skipped.

export interface ByteSource {
  size: number
  read(start: number, end: number): Promise<Uint8Array>
}

export interface IdReadState {
  /** Byte offset of the first record not yet handed out. */
  offset: number
  /** The id column, once known. */
  column: number | null
  delimiter: string | null
  /** The first record was a header and has been skipped (or there was none): detection is finished. */
  started: boolean
}

export const startIdRead = (): IdReadState => ({ offset: 0, column: null, delimiter: null, started: false })

export interface IdBatch {
  ids: string[]
  /** Where to start next time: just past the last record taken. */
  state: IdReadState
  /** Non-blank cells in the id column that weren't record ids, in this batch. */
  invalid: number
  done: boolean
}

const HEADER_NAMES = ["recordid", "contentitemid", "itemid", "assetid", "id"]
const headerKey = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "")
const LF = 0x0a
const QUOTE = 0x22
const SLICE = 1 << 20

export function fileSource(file: Blob): ByteSource {
  return { size: file.size, read: async (start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer()) }
}

/** Splits one CSV record into cells (RFC 4180 quoting). */
export function splitRecord(line: string, delimiter: string): string[] {
  const out: string[] = []
  let cell = ""
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quoted) {
      if (c === '"') {
        if (line[i + 1] === '"') { cell += '"'; i++ } else quoted = false
      } else cell += c
    } else if (c === '"') quoted = true
    else if (c === delimiter) { out.push(cell); cell = "" }
    else cell += c
  }
  out.push(cell)
  return out
}

interface Rec { cells: string[] | null; end: number }

export class IdFileReader {
  private queue: Rec[] = []
  /** Byte offset where the next unparsed record starts. */
  private scanAt: number
  private state: IdReadState
  private decoder = new TextDecoder("utf-8")

  constructor(private src: ByteSource, state: IdReadState, private sliceSize = SLICE) {
    this.state = { ...state }
    this.scanAt = state.offset
  }

  /** Parses the next slice into whole records. Returns false at the end of the file. */
  private async fill(): Promise<boolean> {
    if (this.scanAt >= this.src.size) return false
    let size = this.sliceSize
    for (;;) {
      const end = Math.min(this.src.size, this.scanAt + size)
      const bytes = await this.src.read(this.scanAt, end)
      const atEof = end >= this.src.size
      let recStart = 0
      let quotes = 0
      let any = false
      for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i]
        if (b === QUOTE) quotes++
        else if (b === LF && quotes % 2 === 0) {
          this.queue.push(this.parse(bytes.subarray(recStart, i), this.scanAt + i + 1))
          recStart = i + 1
          quotes = 0
          any = true
        }
      }
      if (atEof && recStart < bytes.length) {
        this.queue.push(this.parse(bytes.subarray(recStart), this.scanAt + bytes.length))
        recStart = bytes.length
        any = true
      }
      if (any) { this.scanAt += recStart; return true }
      // One record longer than the slice: read a bigger slice from the same place.
      if (atEof) { this.scanAt = this.src.size; return false }
      size *= 2
    }
  }

  private parse(bytes: Uint8Array, end: number): Rec {
    let text = this.decoder.decode(bytes)
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    text = text.replace(/\r$/, "")
    if (!text.trim() || text.trimStart().startsWith("#")) return { cells: null, end }
    if (!this.state.delimiter) {
      const count = (ch: string) => text.split(ch).length - 1
      const tabs = count("\t"), semis = count(";"), commas = count(",")
      this.state.delimiter = tabs > commas && tabs >= semis ? "\t" : semis > commas ? ";" : ","
    }
    return { cells: splitRecord(text, this.state.delimiter), end }
  }

  /** Decides the id column from the first record (and the second, when the first is a header it doesn't recognise). */
  private detect(first: Rec): "header" | "data" | "unknown-header" {
    const cells = first.cells!
    for (const want of HEADER_NAMES) {
      const i = cells.findIndex((c) => headerKey(c) === want)
      if (i >= 0) { this.state.column = i; return "header" }
    }
    const i = cells.findIndex((c) => normalizeId(c))
    if (i >= 0) { this.state.column = i; return "data" }
    return "unknown-header"
  }

  /** Up to `max` ids, and the state to save once they have been handled. */
  async next(max: number): Promise<IdBatch> {
    const ids: string[] = []
    let invalid = 0
    while (ids.length < max) {
      if (!this.queue.length && !(await this.fill())) break
      const rec = this.queue.shift()!
      if (rec.cells && !this.state.started) {
        if (this.state.column == null) {
          const kind = this.detect(rec)
          if (kind === "unknown-header") {
            // Look at the next data record for the column; the unknown first record is the header.
            const peek = await this.peekRecord()
            const i = peek?.cells ? peek.cells.findIndex((c) => normalizeId(c)) : -1
            if (i < 0) throw new Error("No record id column found. Use a column headed record_id (or Record ID), or a first column of record ids.")
            this.state.column = i
            this.state.started = true
            this.state.offset = rec.end
            continue
          }
          this.state.started = true
          if (kind === "header") { this.state.offset = rec.end; continue }
        } else this.state.started = true
      }
      this.state.offset = rec.end
      if (!rec.cells) continue
      const cell = (rec.cells[this.state.column!] ?? "").trim()
      if (!cell) continue
      const id = normalizeId(cell)
      if (id) ids.push(id)
      else invalid++
    }
    const done = !this.queue.length && this.scanAt >= this.src.size
    return { ids, state: { ...this.state }, invalid, done }
  }

  private async peekRecord(): Promise<Rec | null> {
    for (;;) {
      const r = this.queue.find((x) => x.cells)
      if (r) return r
      if (!(await this.fill())) return null
    }
  }
}

/** Counts the record ids in a file (a quick local read, a slice at a time). */
export async function countIdsInFile(file: Blob): Promise<{ ids: number; invalid: number }> {
  const reader = new IdFileReader(fileSource(file), startIdRead())
  let ids = 0
  let invalid = 0
  for (;;) {
    const b = await reader.next(20_000)
    ids += b.ids.length
    invalid += b.invalid
    if (b.done) return { ids, invalid }
  }
}
