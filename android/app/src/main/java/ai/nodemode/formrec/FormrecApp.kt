package ai.nodemode.formrec

import android.app.Application

class FormrecApp : Application() {
    val library: Library by lazy { Library(this) }
    val engine: Engine by lazy { Engine(this) }
}
