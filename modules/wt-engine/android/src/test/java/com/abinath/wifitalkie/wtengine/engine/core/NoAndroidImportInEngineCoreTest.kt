package com.abinath.wifitalkie.wtengine.engine.core

import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class NoAndroidImportInEngineCoreTest {
  @Test
  fun engineCoreSourcesContainNoAndroidImports() {
    val dirPath = requireNotNull(System.getProperty("wt.engineCoreSrcDir")) {
      "System property wt.engineCoreSrcDir must be configured by build.gradle"
    }
    val root = File(dirPath)
    assertTrue("engine/core source directory must exist: ${root.absolutePath}", root.isDirectory)

    val sourceFiles = root.walkTopDown()
      .filter { it.isFile && (it.extension == "kt" || it.extension == "java") }
      .toList()
    assertTrue("Expected at least one source file under engine/core", sourceFiles.isNotEmpty())

    val violations = mutableListOf<String>()
    for (file in sourceFiles) {
      file.readLines().forEachIndexed { idx, rawLine ->
        val line = rawLine.trim()
        if (
          line.startsWith("import android.") ||
          line.startsWith("import androidx.") ||
          line.startsWith("import java.net.")
        ) {
          violations.add("${file.relativeTo(root)}:${idx + 1}: $line")
        }
      }
    }

    assertTrue(
      "Forbidden android.* imports found in engine.core:\n${violations.joinToString("\n")}",
      violations.isEmpty()
    )
  }
}
