import UIKit
import Capacitor
import ObjectiveC

@discardableResult
func handleGoogleSignInURL(_ url: URL) -> Bool {
    guard let gidClass = NSClassFromString("GIDSignIn") else {
        return false
    }
    let sharedSelector = NSSelectorFromString("sharedInstance")
    guard let sharedMethod = class_getClassMethod(gidClass, sharedSelector) else {
        return false
    }
    typealias SharedInstanceFn = @convention(c) (AnyClass, Selector) -> Unmanaged<AnyObject>?
    let getShared = unsafeBitCast(method_getImplementation(sharedMethod), to: SharedInstanceFn.self)
    guard let sharedInstance = getShared(gidClass, sharedSelector)?.takeUnretainedValue() else {
        return false
    }
    let handleSelector = NSSelectorFromString("handleURL:")
    guard let instanceClass = object_getClass(sharedInstance),
          let handleMethod = class_getInstanceMethod(instanceClass, handleSelector) else {
        return false
    }
    typealias HandleURLFn = @convention(c) (AnyObject, Selector, NSURL) -> ObjCBool
    let handleURL = unsafeBitCast(method_getImplementation(handleMethod), to: HandleURLFn.self)
    return handleURL(sharedInstance, handleSelector, url as NSURL).boolValue
}

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Override point for customization after application launch.
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Sent when the application is about to move from active to inactive state. This can occur for certain types of temporary interruptions (such as an incoming phone call or SMS message) or when the user quits the application and it begins the transition to the background state.
        // Use this method to pause ongoing tasks, disable timers, and invalidate graphics rendering callbacks. Games should use this method to pause the game.
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Use this method to release shared resources, save user data, invalidate timers, and store enough application state information to restore your application to its current state in case it is terminated later.
        // If your application supports background execution, this method is called instead of applicationWillTerminate: when the user quits.
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        // Restart any tasks that were paused (or not yet started) while the application was inactive. If the application was previously in the background, optionally refresh the user interface.
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
    }

    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration",
                                          sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }

    // Required by @capacitor-firebase/authentication's native Google Sign-In: the
    // GoogleSignIn SDK redirects back into the app via the REVERSED_CLIENT_ID URL
    // scheme after the user grants permissions on Google's side. Without forwarding
    // that callback to ApplicationDelegateProxy, the SDK's pending sign-in call never
    // resolves and the app hangs on "Authorising" forever.
    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        if handleGoogleSignInURL(url) {
            _ = ApplicationDelegateProxy.shared.application(app, open: url, options: options)
            return true
        }
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }
}
