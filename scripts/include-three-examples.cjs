module.exports = function includeThreeExamples(filePath) {
  const normalizedPath = filePath.replace(/\\/g, '/')
  return /\/node_modules\/three\/examples(?:\/jsm(?:\/.*)?)?$/.test(normalizedPath)
}
