- **Never compare a fixed date constant against rows stamped at real time: that is a time bomb. Its
  signature is a red beginning at a clock boundary with no diff involved.** Compare the last green run's
  timestamp against the first red one before blaming a change. Stamp through the injected clock at
  the write seam; moving the constant only re-arms it. *(#2250)*
