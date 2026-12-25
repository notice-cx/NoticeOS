/**
 * Whether Docker's output says an image was not unpacked. It can name the
 * image, run out of disk while it unpacks it, and still exit 0, so neither
 * the exit code nor the image's ID proves that the image can run.
 */
export function unpackFailed({ stdout = '', stderr = '' } = {}) {
  return /no space left on device|(?:failed|error|unable) (?:to |while )?(?:register|extract|unpack|apply|process)/iu.test(`${stdout}\n${stderr}`);
}
