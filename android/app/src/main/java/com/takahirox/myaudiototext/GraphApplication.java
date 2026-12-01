package com.takahirox.myaudiototext;

import android.app.Application;

public final class GraphApplication extends Application {
    private GraphHost graphHost;

    GraphHost graphHost() {
        if (graphHost == null) graphHost = new GraphHost(this);
        return graphHost;
    }
}
