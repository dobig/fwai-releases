// fwai: a plugin tab's icon on the Android tab bar. JS sends `plugin_<icon id>` per plugin tab
// (apps/mobile/src/fwai/plugins/fwaiPluginIcons.ts); each is a Material icon this module ships.
package expo.modules.t3nativecontrols

internal fun fwaiPluginIcon(name: String): Int = when (name) {
  "plugin_grid" -> R.drawable.t3_plugin_grid
  "plugin_kanban" -> R.drawable.t3_plugin_kanban
  "plugin_chart" -> R.drawable.t3_plugin_chart
  "plugin_calendar" -> R.drawable.t3_plugin_calendar
  "plugin_terminal" -> R.drawable.t3_plugin_terminal
  "plugin_bolt" -> R.drawable.t3_plugin_bolt
  "plugin_sparkles" -> R.drawable.t3_plugin_sparkles
  "plugin_checklist" -> R.drawable.t3_plugin_checklist
  "plugin_clock" -> R.drawable.t3_plugin_clock
  "plugin_database" -> R.drawable.t3_plugin_database
  "plugin_globe" -> R.drawable.t3_plugin_globe
  "plugin_layers" -> R.drawable.t3_plugin_layers
  "plugin_wrench" -> R.drawable.t3_plugin_wrench
  "plugin_bookmark" -> R.drawable.t3_plugin_bookmark
  "plugin_compass" -> R.drawable.t3_plugin_compass
  "plugin_inbox" -> R.drawable.t3_plugin_inbox
  "plugin_folder" -> R.drawable.t3_plugin_folder
  "plugin_code" -> R.drawable.t3_plugin_code
  "plugin_flag" -> R.drawable.t3_plugin_flag
  else -> R.drawable.t3_plugin_puzzle
}
