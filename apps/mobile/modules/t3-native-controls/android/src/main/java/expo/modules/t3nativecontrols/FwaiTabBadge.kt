package expo.modules.t3nativecontrols

import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable

/** fwai: chat, a tab's unread count over its icon; the icon alone without one. */
@Composable
internal fun FwaiBadged(badge: String?, icon: @Composable () -> Unit) {
  if (badge == null) {
    icon()
    return
  }
  BadgedBox(badge = { Badge { Text(badge) } }) { icon() }
}
